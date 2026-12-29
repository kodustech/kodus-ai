/**
 * Second pass for convention findings — eval-style, mocked model, zero LLM.
 *
 * Fixture (invented domain): a greenhouse-irrigation service whose team guide
 * says valve handlers log the zone id and never return a bare boolean. The
 * finder reports the SAME findings on both runs:
 *   - two convention findings quoting the guide verbatim,
 *   - one convention finding whose quote the guide does not contain,
 *   - one convention finding backed by an ast-grep match in this run,
 *   - one convention finding citing an ast-grep rule the run never matched,
 *   - one bug finding.
 * The judge behaves like a model under each prompt: under HV2 it refutes the
 * convention findings as "pure code style"; under the convention prompt it
 * keeps a finding whose quoted rule the code breaks.
 *
 * Proves: HV2 alone drops the real convention findings; the convention path
 * keeps them; a quote that is not in the guide is never kept on either path.
 */
jest.mock('@libs/llm/model-invocation', () => ({
    resolveModelConfig: jest.fn(),
}));
const mockLog = jest.fn();
jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: (...args: unknown[]) => mockLog(...args),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
    }),
}));

import { MockLanguageModelV3 } from 'ai/test';
import { resolveModelConfig } from '@libs/llm/model-invocation';

import type { ProgressLedger } from '@libs/agent-harness/domain/contracts/progress.contract';
import type { ToolContext } from '@libs/agent-harness/domain/contracts/tool.contract';
import { AiSdkAgentRunner } from '@libs/agent-harness/infrastructure/ai-sdk/ai-sdk-agent-runner';
import { InMemoryToolRegistry } from '@libs/agent-harness/infrastructure/tools/in-memory-tool-registry';

import {
    AstGrepOutputLog,
    ReadFileOutputLog,
    recordAstGrepOutputs,
    recordReadFileOutputs,
} from '@libs/code-review/infrastructure/agents/core/convention-check';
import {
    buildFinderAgentSpec,
    runFinderWithVerify,
    type FinderSuggestion,
} from '@libs/code-review/infrastructure/agents/core/finder.agent';

const GUIDE = 'docs/guides/valve-api.md';
const GUIDE_TEXT = `# Valve API guide

## Handlers

Every valve handler **must** log the zone id
before it opens a valve.

Handlers return \`ValveResult\`, never a bare boolean.

## Tests

Test helpers may skip logging.
`;

const LOGGING = {
    relevantFile: 'src/valves/open-valve.handler.ts',
    suggestionContent:
        'CONV-LOG: the handler opens the valve without logging the zone id.',
    existingCode: 'await valve.open(zone);',
    improvedCode: 'logger.info({ zoneId: zone.id }); await valve.open(zone);',
    oneSentenceSummary: 'Log the zone id before opening the valve',
    kind: 'convention',
    source: {
        file: GUIDE,
        section: 'Handlers',
        quote: 'Every valve handler must log the zone id before it opens a valve.',
    },
};
const RESULT_TYPE = {
    relevantFile: 'src/valves/drain-valve.handler.ts',
    suggestionContent:
        'CONV-RESULT: the handler returns a bare boolean instead of ValveResult.',
    existingCode: 'return true;',
    improvedCode: "return { status: 'drained' } as ValveResult;",
    oneSentenceSummary: 'Return ValveResult instead of a boolean',
    kind: 'convention',
    source: {
        file: GUIDE,
        section: 'Handlers',
        quote: 'Handlers return ValveResult, never a bare boolean.',
    },
};
const INVENTED = {
    relevantFile: 'src/valves/open-valve.handler.ts',
    suggestionContent:
        'CONV-METRIC: the handler does not emit an opening metric.',
    existingCode: 'await valve.open(zone);',
    improvedCode: "metrics.inc('valve.open'); await valve.open(zone);",
    oneSentenceSummary: 'Emit a metric when a valve opens',
    kind: 'convention',
    source: {
        file: GUIDE,
        section: 'Handlers',
        quote: 'Every valve opening must emit a metric.',
    },
};
const AST_PROVEN = {
    relevantFile: 'src/valves/close-valve.handler.ts',
    suggestionContent: 'CONV-AST: the handler returns a bare boolean.',
    existingCode: 'return false;',
    improvedCode: "return { status: 'closed' } as ValveResult;",
    oneSentenceSummary: 'Return ValveResult instead of a boolean',
    kind: 'convention',
    source: { file: 'ast-grep:no-bare-boolean', quote: 'no bare boolean' },
};
const AST_UNPROVEN = {
    relevantFile: 'src/valves/schedule.handler.ts',
    suggestionContent: 'CONV-AST-FAKE: the handler returns a bare boolean.',
    existingCode: 'return true;',
    improvedCode: "return { status: 'scheduled' } as ValveResult;",
    oneSentenceSummary: 'Return ValveResult instead of a boolean',
    kind: 'convention',
    source: { file: 'ast-grep:no-bare-boolean', quote: 'no bare boolean' },
};
const BUG = {
    relevantFile: 'src/valves/open-valve.handler.ts',
    suggestionContent:
        'BUG: zone can be undefined when the schedule is empty, so zone.id throws.',
    existingCode: 'await valve.open(zone);',
    improvedCode: 'if (!zone) return; await valve.open(zone);',
    oneSentenceSummary: 'Guard against an undefined zone',
    kind: 'bug',
};

const FINDINGS = {
    reasoning: 'six candidates',
    suggestions: [
        LOGGING,
        RESULT_TYPE,
        INVENTED,
        AST_PROVEN,
        AST_UNPROVEN,
        BUG,
    ],
};

/** Prompts the convention judge received (to check it saw the guide). */
let conventionPrompts: string[] = [];
/** What the finder submits; a test may swap it. */
let submitted: { reasoning: string; suggestions: unknown[] } = FINDINGS;
/** Finder steps so far — module level: a fresh mock model is built per call. */
let finderStep = 0;
type ScriptedCall = { name: string; input: Record<string, unknown> };
const AST_GREP_CALL: ScriptedCall = {
    name: 'astGrep',
    input: { rule: 'no-bare-boolean' },
};
/** Tool calls the finder makes before it submits; a test may swap them. */
let finderCalls: ScriptedCall[] = [AST_GREP_CALL];
/** Tool calls the synthesis rescue makes before it submits. */
let rescueCalls: ScriptedCall[] = [];
let rescueStep = 0;

/** One model drives the finder and both judges on the same runner.
 *  - finder: astGrep(...) then submitResult(FINDINGS)
 *  - HV2 judge: refutes every CONV-* claim as pure code style, keeps BUG
 *  - convention judge: keeps (the code breaks the quoted rule) */
function model() {
    const doGenerate = (async (opts: any) => {
        const all = JSON.stringify(opts?.prompt ?? opts ?? '');
        let tc: any;
        if (all.includes('TEAM CONVENTIONS')) {
            conventionPrompts.push(all);
            tc = {
                id: 'cv',
                name: 'submitVerdict',
                input: { keep: true, rationale: 'code breaks the quoted rule' },
            };
        } else if (all.includes('surgical code review verifier')) {
            const style = all.includes('CONV-');
            tc = {
                id: 'hv',
                name: 'submitVerdict',
                input: style
                    ? {
                          keep: false,
                          rationale: 'pure code style, not a behavior bug',
                      }
                    : { keep: true, rationale: 'confirmed' },
            };
        } else if (
            all.includes('AlreadyInspectedFiles') &&
            rescueStep < rescueCalls.length
        ) {
            const call = rescueCalls[rescueStep++];
            tc = { id: `r${rescueStep}`, ...call };
        } else if (
            !all.includes('AlreadyInspectedFiles') &&
            finderStep < finderCalls.length
        ) {
            const call = finderCalls[finderStep++];
            tc = { id: `t${finderStep}`, ...call };
        } else {
            tc = { id: 'f', name: 'submitResult', input: submitted };
        }
        return {
            content: [
                {
                    type: 'tool-call',
                    toolCallId: tc.id,
                    toolName: tc.name,
                    input: JSON.stringify(tc.input),
                },
            ],
            finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
            usage: { inputTokens: 5, outputTokens: 5 },
            warnings: [],
        };
    }) as any;
    return new MockLanguageModelV3({ doGenerate });
}

const mockResolve = resolveModelConfig as jest.Mock;
beforeEach(() => {
    submitted = FINDINGS;
    conventionPrompts = [];
    finderStep = 0;
    finderCalls = [AST_GREP_CALL];
    rescueCalls = [];
    rescueStep = 0;
    mockResolve.mockReset();
    mockResolve.mockImplementation(() => ({
        model: model(),
        callOptions: {},
        providerOptions: {},
        modelName: 'mock',
        usageIdentity: {},
    }));
});

const ledger: ProgressLedger = {
    markFromToolCall: () => undefined,
    summary: () => ({
        totalTargets: 0,
        pendingTargets: 0,
        criticalTotal: 0,
        criticalPending: 0,
    }),
    debtNote: () => null,
};
const ctx: ToolContext = { runId: 'convention-second-pass' };

/** ast-grep stand-in: matches the rule in close-valve only. readFile lets the
 *  evidence gate see the finder investigated the files. */
function tools() {
    return new InMemoryToolRegistry([
        {
            name: 'astGrep',
            description: 'structural search',
            inputSchema: {
                type: 'object',
                properties: { rule: { type: 'string' } },
            },
            execute: async () => ({
                output: '1 match for the rules:\nsrc/valves/close-valve.handler.ts:14:5 [no-bare-boolean] Return ValveResult\n  return false;',
            }),
        },
    ]);
}

async function run(
    withConventionPath: boolean,
    extra: Record<string, unknown> = {},
    // Other files of the target branch, besides the guide.
    onTarget: Record<string, string> = {},
) {
    const astGrepLog = new AstGrepOutputLog();
    const registry = withConventionPath
        ? recordAstGrepOutputs(tools(), astGrepLog)
        : tools();
    const finderSpec = buildFinderAgentSpec({
        systemPrompt: 'review valves against the team guides',
        modelId: 'mock',
        tools: registry,
        coverageLedger: ledger,
        acceptsConventions: withConventionPath,
    });
    finderStep = 0;
    const readGuide = jest.fn(async (file: string) =>
        file === GUIDE ? GUIDE_TEXT : (onTarget[file] ?? null),
    );
    const r = await runFinderWithVerify(
        {
            runner: new AiSdkAgentRunner(undefined),
            finderSpec,
            modelId: 'mock',
            tools: registry,
            skipHeavyPasses: true,
            ...extra,
            ...(withConventionPath && {
                conventionCheck: { readGuide, guideFiles: [GUIDE], astGrepLog },
            }),
        },
        { prompt: 'review' },
        ctx,
    );
    return { r, readGuide };
}

const tagOf = (f: FinderSuggestion) => f.suggestionContent.split(':')[0];

describe('convention findings: HV2 path vs convention path (same findings)', () => {
    it('HV2 alone drops every convention finding as style and keeps the bug', async () => {
        const { r } = await run(false);
        expect(r.kept.map(tagOf)).toEqual(['BUG']);
        expect(r.droppedByVerify.map((d) => tagOf(d.finding)).sort()).toEqual(
            [
                'CONV-AST',
                'CONV-AST-FAKE',
                'CONV-LOG',
                'CONV-METRIC',
                'CONV-RESULT',
            ].sort(),
        );
        expect(r.droppedByQuoteCheck).toEqual([]);
    });

    it('the convention path keeps the real convention findings in finder order', async () => {
        const { r, readGuide } = await run(true);
        expect(r.kept.map(tagOf)).toEqual([
            'CONV-LOG',
            'CONV-RESULT',
            'CONV-AST',
            'BUG',
        ]);
        expect(r.droppedByVerify).toEqual([]);
        expect(r.unverified).toEqual([]);
        // The guide is read once, from the injected target-branch reader.
        expect(readGuide).toHaveBeenCalledTimes(1);
        expect(readGuide).toHaveBeenCalledWith(GUIDE);
        // kind/source survive to the output.
        expect(r.kept[0].kind).toBe('convention');
        expect(r.kept[0].source?.quote).toBe(LOGGING.source.quote);
    });

    it('never keeps an invented quote or an unproven ast-grep citation', async () => {
        for (const withConventionPath of [false, true]) {
            const { r } = await run(withConventionPath);
            const kept = r.kept.map(tagOf);
            expect(kept).not.toContain('CONV-METRIC');
            expect(kept).not.toContain('CONV-AST-FAKE');
        }
        const { r } = await run(true);
        expect(r.droppedByQuoteCheck.map((q) => tagOf(q.finding))).toEqual([
            'CONV-METRIC',
            'CONV-AST-FAKE',
        ]);
        expect(
            r.droppedByQuoteCheck.every((q) => q.reason === 'quote-not-found'),
        ).toBe(true);
    });

    it('logs the quote gate drops by reason with the review ids, never the quote', async () => {
        mockLog.mockClear();
        await run(true, {
            telemetryMetadata: {
                organizationId: 'org-1',
                teamId: 'team-1',
                repositoryId: 'repo-1',
                pullRequestId: 7,
            },
            agentName: 'kodus-custom-agent-valves',
        });
        const call = mockLog.mock.calls.find(([entry]) =>
            String(entry?.message).startsWith('[quote-check]'),
        );
        expect(call?.[0].metadata).toEqual(
            expect.objectContaining({
                organizationId: 'org-1',
                teamId: 'team-1',
                repositoryId: 'repo-1',
                pullRequestId: 7,
                agent: 'kodus-custom-agent-valves',
                byReason: expect.objectContaining({
                    'quote not in guide': 1,
                }),
            }),
        );
        expect(JSON.stringify(call?.[0])).not.toContain(LOGGING.source.quote);
    });

    it('the convention judge sees the quoted rule and its guide section; the ast-grep match skips the judge', async () => {
        const { r } = await run(true);
        // Two quoted findings judged; the ast-grep-proven one is not.
        const judged = new Set(
            conventionPrompts.map((p) => /Claim: (CONV-[A-Z-]+):/.exec(p)?.[1]),
        );
        expect([...judged].sort()).toEqual(['CONV-LOG', 'CONV-RESULT']);
        const logPrompt = conventionPrompts.find((p) =>
            p.includes('CONV-LOG'),
        )!;
        expect(logPrompt).toContain('Quoted rule');
        expect(logPrompt).toContain('## Handlers');
        expect(logPrompt).not.toContain('Test helpers may skip logging');
        const astIdx = r.kept.findIndex((f) => tagOf(f) === 'CONV-AST');
        expect(r.keptParseMode[astIdx]).toBe('proof');
    });
});

describe('convention findings sourced from a tool', () => {
    it('checks a finding that cites a CLI as a bug instead of dropping it at the quote gate', async () => {
        // The model marked jscpd's duplicate report "convention" with the CLI
        // as its source: no rule to quote, so the quote gate dropped all four.
        const TOOL = {
            relevantFile: 'src/valves/drain-valve.handler.ts',
            suggestionContent:
                'TOOL-DUP: drain and open repeat the same 30-line retry block.',
            existingCode: 'for (let i = 0; i < 3; i++) {',
            improvedCode: 'await withRetry(() => valve.drain(zone));',
            oneSentenceSummary: 'Extract the duplicated retry block',
            kind: 'convention',
            source: { file: 'jscpd', quote: 'Clone found (typescript)' },
        };
        submitted = { reasoning: 'one clone', suggestions: [TOOL, BUG] };
        const { r, readGuide } = await run(true);
        expect(r.droppedByQuoteCheck).toEqual([]);
        expect(r.kept.map(tagOf)).toEqual(['BUG', 'TOOL-DUP']);
        const tool = r.kept.find((f) => tagOf(f) === 'TOOL-DUP')!;
        expect(tool.kind).toBe('bug');
        expect(tool.source).toBeUndefined();
        expect(readGuide).not.toHaveBeenCalled();
    });
});

describe('convention findings sourced from a code file', () => {
    // Production shape: the model marked a finding "convention" and cited a
    // line of the repository's code as the pattern to follow. That is not a
    // team rule, so the quote gate dropped it as "not a guide linked to this
    // review"; it is a claim about the code, checked as a bug.
    const CODE = {
        relevantFile: 'src/valves/drain-valve.handler.ts',
        suggestionContent:
            'CODE-PATTERN: drain returns a bare status while open wraps it in ValveResult.',
        existingCode: 'return status;',
        improvedCode: 'return { status } as ValveResult;',
        oneSentenceSummary: 'Return ValveResult like the open handler does',
        kind: 'convention',
        source: {
            file: 'src/valves/open-valve.handler.ts',
            quote: 'return { status: result.status } as ValveResult;',
        },
    };

    const OPEN_HANDLER = `export async function openValve(zone: string): Promise<ValveResult> {
    const result = await valve.open(zone);
    return { status: result.status } as ValveResult;
}
`;

    it('checks it as a bug instead of dropping it at the quote gate', async () => {
        submitted = { reasoning: 'one pattern', suggestions: [CODE, BUG] };
        const { r, readGuide } = await run(
            true,
            {},
            { 'src/valves/open-valve.handler.ts': OPEN_HANDLER },
        );
        expect(r.droppedByQuoteCheck).toEqual([]);
        expect(r.kept.map(tagOf)).toEqual(['BUG', 'CODE-PATTERN']);
        const code = r.kept.find((f) => tagOf(f) === 'CODE-PATTERN')!;
        expect(code.kind).toBe('bug');
        expect(code.source).toBeUndefined();
        // The pattern it shows is read where the gate reads guides.
        expect(readGuide).toHaveBeenCalledWith(
            'src/valves/open-valve.handler.ts',
        );
    });

    // Code holds "..." (spread, rest): that is code, not a shortened quote.
    it('checks a quoted pattern holding a spread as a bug', async () => {
        const SPREAD = {
            ...CODE,
            source: {
                file: 'src/valves/open-valve.handler.ts',
                quote: 'return { ...result, zone } as ValveResult;',
            },
        };
        submitted = { reasoning: 'one pattern', suggestions: [SPREAD, BUG] };
        const { r } = await run(
            true,
            {},
            {
                'src/valves/open-valve.handler.ts':
                    'export async function openValve(zone: string) {\n    const result = await valve.open(zone);\n    return { ...result, zone } as ValveResult;\n}\n',
            },
        );
        expect(r.droppedByQuoteCheck).toEqual([]);
        expect(r.kept.map(tagOf)).toEqual(['BUG', 'CODE-PATTERN']);
    });

    // Markdown marks alone normalize to nothing, which every file "holds".
    it('drops it when the quote is only markdown marks', async () => {
        const MARKS = {
            ...CODE,
            source: { file: 'src/valves/open-valve.handler.ts', quote: '**' },
        };
        submitted = { reasoning: 'one pattern', suggestions: [MARKS, BUG] };
        const { r } = await run(
            true,
            {},
            { 'src/valves/open-valve.handler.ts': OPEN_HANDLER },
        );
        expect(r.kept.map(tagOf)).toEqual(['BUG']);
        expect(r.droppedByQuoteCheck.map((q) => tagOf(q.finding))).toEqual([
            'CODE-PATTERN',
        ]);
    });

    // A pattern the model made up has nothing for the verifier to compare.
    it.each([
        [
            'the cited file does not hold the quoted code',
            {
                'src/valves/open-valve.handler.ts':
                    'export async function openValve(zone: string) {\n    return valve.open(zone);\n}\n',
            },
        ],
        ['the cited file is not on the target branch', {}],
    ])('drops it when %s', async (_label, onTarget) => {
        submitted = { reasoning: 'one pattern', suggestions: [CODE, BUG] };
        const { r } = await run(true, {}, onTarget);
        expect(r.kept.map(tagOf)).toEqual(['BUG']);
        expect(r.droppedByQuoteCheck.map((q) => tagOf(q.finding))).toEqual([
            'CODE-PATTERN',
        ]);
        expect(r.droppedByQuoteCheck[0].detail).toBe(
            'quoted code not found in src/valves/open-valve.handler.ts on the target branch',
        );
    });

    it('still drops a document that is not linked', async () => {
        const DOC = {
            ...CODE,
            suggestionContent: 'DOC-RULE: drain returns a bare status.',
            source: {
                file: 'docs/valves/unlinked.md',
                quote: 'Handlers return ValveResult, never a bare status.',
            },
        };
        submitted = { reasoning: 'one rule', suggestions: [DOC, BUG] };
        const { r } = await run(true);
        expect(r.droppedByQuoteCheck.map((q) => tagOf(q.finding))).toEqual([
            'DOC-RULE',
        ]);
        expect(r.droppedByQuoteCheck[0].detail).toBe(
            'docs/valves/unlinked.md is not a guide linked to this review',
        );
    });
});

describe('convention findings sourced from a team system record (#2384)', () => {
    // Production shape: the agent's prompt tells it to cite the tracker issue
    // a finding rests on; the model marked it "convention" with the issue as
    // its source, and the quote gate dropped it as "not a guide".
    const RECORD = {
        relevantFile: 'src/valves/drain-valve.handler.ts',
        suggestionContent:
            'TRACKER-REQ: drain now skips the zone lock that IRR-12 requires.',
        existingCode: 'await valve.drain(zone);',
        improvedCode: 'await withZoneLock(zone, () => valve.drain(zone));',
        oneSentenceSummary: 'Drain skips the zone lock IRR-12 requires',
        kind: 'convention',
        source: {
            file: 'Tracker issue IRR-12',
            quote: 'Every drain takes the zone lock',
        },
    };

    it('checks it as a bug when the agent has that system, instead of dropping it at the quote gate', async () => {
        submitted = {
            reasoning: 'one requirement',
            suggestions: [RECORD, BUG],
        };
        const { r, readGuide } = await run(true, {
            teamSystemTools: ['Tracker__get_issue'],
        });
        expect(r.droppedByQuoteCheck).toEqual([]);
        const record = r.kept.find((f) => tagOf(f) === 'TRACKER-REQ')!;
        expect(record.kind).toBe('bug');
        expect(record.source).toBeUndefined();
        expect(readGuide).not.toHaveBeenCalled();
    });

    it('still takes the quote gate without that system', async () => {
        submitted = {
            reasoning: 'one requirement',
            suggestions: [RECORD, BUG],
        };
        const { r } = await run(true);
        expect(r.droppedByQuoteCheck.map((q) => tagOf(q.finding))).toEqual([
            'TRACKER-REQ',
        ]);
    });
});

describe('convention findings: the judge runs on the check model', () => {
    it('sends the convention verify calls to the verify runner, not the finder runner', async () => {
        const astGrepLog = new AstGrepOutputLog();
        const registry = recordAstGrepOutputs(tools(), astGrepLog);
        const finderSpec = buildFinderAgentSpec({
            systemPrompt: 'review valves against the team guides',
            modelId: 'mock',
            tools: registry,
            coverageLedger: ledger,
            acceptsConventions: true,
        });
        finderStep = 0;
        const runner = new AiSdkAgentRunner(undefined);
        const verifyRunner = new AiSdkAgentRunner(undefined);
        const finderRun = jest.spyOn(runner, 'run');
        const checkRun = jest.spyOn(verifyRunner, 'run');
        const conventionCalls = (spy: jest.SpyInstance) =>
            spy.mock.calls.filter(([spec]) =>
                String(spec?.runName ?? '').endsWith('convention-verify'),
            );

        await runFinderWithVerify(
            {
                runner,
                verifyRunner,
                verifyModelId: 'check-model',
                finderSpec,
                modelId: 'mock',
                tools: registry,
                skipHeavyPasses: true,
                conventionCheck: {
                    readGuide: async (file: string) =>
                        file === GUIDE ? GUIDE_TEXT : null,
                    guideFiles: [GUIDE],
                    astGrepLog,
                },
            },
            { prompt: 'review' },
            ctx,
        );

        expect(conventionCalls(finderRun)).toHaveLength(0);
        expect(conventionCalls(checkRun)).toHaveLength(2);
    });
});

describe('convention findings quoting a repository instruction file the review loaded', () => {
    const INSTRUCTIONS = {
        path: 'AGENTS.md',
        content: `# Valves

- Valve handlers never retry an open themselves; the scheduler retries.
`,
    };
    const QUOTES_INSTRUCTIONS = {
        relevantFile: 'src/valves/open-valve.handler.ts',
        suggestionContent:
            'CONV-AGENTS: the handler retries a failed open in a loop.',
        existingCode: 'for (let i = 0; i < 3; i++) await valve.open(zone);',
        improvedCode: 'await valve.open(zone);',
        oneSentenceSummary: 'Leave retries to the scheduler',
        kind: 'convention',
        source: {
            file: 'AGENTS.md',
            section: 'Valves',
            quote: 'Valve handlers never retry an open themselves; the scheduler retries.',
        },
    };

    async function runWith(
        instructionFiles?: Array<{ path: string; content: string }>,
    ) {
        submitted = {
            reasoning: 'one convention from AGENTS.md',
            suggestions: [QUOTES_INSTRUCTIONS, BUG],
        };
        const astGrepLog = new AstGrepOutputLog();
        const registry = recordAstGrepOutputs(tools(), astGrepLog);
        const finderSpec = buildFinderAgentSpec({
            systemPrompt: 'review valves against the team conventions',
            modelId: 'mock',
            tools: registry,
            coverageLedger: ledger,
            acceptsConventions: true,
        });
        finderStep = 0;
        return runFinderWithVerify(
            {
                runner: new AiSdkAgentRunner(undefined),
                finderSpec,
                modelId: 'mock',
                tools: registry,
                skipHeavyPasses: true,
                conventionCheck: {
                    readGuide: async () => null,
                    guideFiles: [],
                    astGrepLog,
                    ...(instructionFiles && { instructionFiles }),
                },
            },
            { prompt: 'review' },
            ctx,
        );
    }

    it('takes it to the convention judge instead of dropping it at the quote gate', async () => {
        const r = await runWith([INSTRUCTIONS]);

        expect(r.droppedByQuoteCheck).toEqual([]);
        expect(r.kept.map(tagOf)).toEqual(['CONV-AGENTS', 'BUG']);
        expect(r.kept[0].source?.file).toBe('AGENTS.md');
    });

    it('still drops it when the review loaded no instruction files', async () => {
        const r = await runWith();

        expect(r.droppedByQuoteCheck.map((q) => tagOf(q.finding))).toEqual([
            'CONV-AGENTS',
        ]);
    });
});

describe('convention findings quoting a spec the pull request implements (#2921)', () => {
    // Fixture: a spec-driven team keeps each change's contract under
    // openspec/changes/<change>/. Nothing there is loaded into the prompt;
    // the agent reads the spec of this pull request and quotes it.
    const SPEC = 'openspec/changes/add-drain-lock/specs/valves/spec.md';
    const SPEC_TEXT = `# Valves

## Requirement: Drain takes the zone lock

Every drain SHALL take the zone lock before it opens the outlet.

#### Scenario: concurrent drain
- WHEN two drains start for one zone
- THEN the second waits for the lock
`;
    const numbered = (text: string, from = 1, to?: number) =>
        text
            .split('\n')
            .slice(from - 1, to)
            .map((line, i) => `${from + i}: ${line}`)
            .join('\n');
    const SPEC_FINDING = {
        relevantFile: 'src/valves/drain-valve.handler.ts',
        suggestionContent:
            'SPEC-LOCK: drain opens the outlet without taking the zone lock.',
        existingCode: 'await valve.drain(zone);',
        improvedCode: 'await withZoneLock(zone, () => valve.drain(zone));',
        oneSentenceSummary: 'Take the zone lock before draining',
        kind: 'convention',
        source: {
            file: SPEC,
            section: 'Requirement: Drain takes the zone lock',
            quote: 'Every drain SHALL take the zone lock before it opens the outlet.',
        },
    };
    const READ_SPEC: ScriptedCall = {
        name: 'readFile',
        input: { path: SPEC },
    };

    async function runWithSpecs(
        pullRequestFiles: string[] = [SPEC],
        // The synthesis rescue is a heavy pass: off unless a test needs it.
        skipHeavyPasses = true,
    ) {
        submitted = {
            reasoning: 'one spec requirement',
            suggestions: [SPEC_FINDING, BUG],
        };
        const astGrepLog = new AstGrepOutputLog();
        const readFileLog = new ReadFileOutputLog();
        const registry = recordReadFileOutputs(
            recordAstGrepOutputs(
                new InMemoryToolRegistry([
                    ...tools().list(),
                    {
                        name: 'readFile',
                        description: 'read a file of the PR head',
                        inputSchema: {
                            type: 'object',
                            properties: { path: { type: 'string' } },
                        },
                        execute: async (args: { path?: string }) =>
                            args.path === SPEC
                                ? { output: numbered(SPEC_TEXT) }
                                : { output: `File not found: ${args.path}` },
                    },
                ]),
                astGrepLog,
            ),
            readFileLog,
        );
        const finderSpec = buildFinderAgentSpec({
            systemPrompt: 'review valves against the spec of this change',
            modelId: 'mock',
            tools: registry,
            coverageLedger: ledger,
            acceptsConventions: true,
        });
        const readGuide = jest.fn(async () => null);
        const r = await runFinderWithVerify(
            {
                runner: new AiSdkAgentRunner(undefined),
                finderSpec,
                modelId: 'mock',
                tools: registry,
                skipHeavyPasses,
                conventionCheck: {
                    readGuide,
                    guideFiles: [],
                    astGrepLog,
                    specs: {
                        patterns: ['openspec/changes/**'],
                        reads: readFileLog,
                        pullRequest: {
                            files: pullRequestFiles,
                            text: 'Drain takes the zone lock',
                        },
                    },
                },
            },
            { prompt: 'review' },
            ctx,
        );
        return { r, readGuide };
    }

    it('takes a quote of the spec the agent read to the convention judge', async () => {
        finderCalls = [READ_SPEC];
        const { r, readGuide } = await runWithSpecs();

        expect(r.droppedByQuoteCheck).toEqual([]);
        expect(r.kept.map(tagOf)).toEqual(['SPEC-LOCK', 'BUG']);
        expect(r.kept[0].source?.file).toBe(SPEC);
        // The judge sees the requirement as it was read, nothing more.
        expect(conventionPrompts.join('\n')).toContain(
            'Every drain SHALL take the zone lock',
        );
        expect(readGuide).not.toHaveBeenCalled();
    });

    it('drops a quote of a spec the agent never read', async () => {
        finderCalls = [];
        const { r } = await runWithSpecs();

        expect(r.kept.map(tagOf)).toEqual(['BUG']);
        expect(r.droppedByQuoteCheck.map((q) => q.detail)).toEqual([
            `${SPEC} matches a linked spec but was not read in this run`,
        ]);
        expect(conventionPrompts).toEqual([]);
    });

    it('counts a read the synthesis rescue made', async () => {
        finderCalls = [];
        rescueCalls = [READ_SPEC];
        const { r } = await runWithSpecs([SPEC], false);

        expect(r.droppedByQuoteCheck).toEqual([]);
        expect(r.kept.map(tagOf)).toContain('SPEC-LOCK');
    });

    it('drops a spec of another change, read or not', async () => {
        finderCalls = [READ_SPEC];
        const { r } = await runWithSpecs(['src/valves/drain-valve.handler.ts']);

        expect(r.kept.map(tagOf)).toEqual(['BUG']);
        expect(r.droppedByQuoteCheck.map((q) => q.detail)).toEqual([
            `${SPEC} matches a linked spec but is not part of this pull request`,
        ]);
    });
});
