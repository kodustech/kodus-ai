import { AgentDegradedError } from '@libs/code-review/infrastructure/agents/engine/review-warnings';
import { KodyRulesAgentProvider } from '@libs/code-review/infrastructure/agents/providers/kody-rules-agent.provider';
import {
    KodyRulesScope,
    KodyRulesType,
} from '@libs/kodyRules/domain/interfaces/kodyRules.interface';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { buildRepoLookup } from '@libs/code-review/infrastructure/agents/collaborators/repo-lookup';
import { LocalSandboxService } from '@libs/sandbox/infrastructure/providers/local-sandbox.service';
import { runStructuredReviewCall } from '@libs/llm/structured-review-call';
import { AiSdkAgentRunner } from '@libs/agent-harness/infrastructure/ai-sdk/ai-sdk-agent-runner';
import {
    judgeKodyRulesSharded,
    shardViolationsWireSchema,
} from '@libs/code-review/infrastructure/agents/collaborators/kody-rules-sharded.judge';
import { kodyRuleEvidenceVerifier } from '@libs/code-review/infrastructure/agents/collaborators/kody-rule-evidence';

// The sharded judge now runs on the LOCAL (Vercel) stack via
// runStructuredReviewCall; mock it at that boundary (one canned response per
// shard call) instead of the old LangChain builder.
//
// LLM.run({ schema }) delegates to runStructuredReviewCall (see libs/llm/llm.ts:
// the structured branch calls `runStructuredReviewCall({ ...params, schema })`),
// so mocking this module IS mocking the real LLM.run boundary this provider hits
// inside its `runJudge` closure. Every field the provider threads
// (schema/system/user/runName/organizationId/attrs/byokConfig) is asserted off
// `mockRunStructuredReviewCall.mock.calls`.
jest.mock('@libs/llm/structured-review-call', () => ({
    runStructuredReviewCall: jest.fn(),
}));
const mockRunStructuredReviewCall = runStructuredReviewCall as jest.Mock;

// The provider's `runJudge` closure is a private, un-exported inner function.
// To reach the LLM.run boundary in isolation (request assembly + envelope
// extraction) we mock the sharded judge with a jest.fn that DEFAULTS to the
// REAL implementation (so the existing end-to-end tests keep running the real
// file×rule sweep), and in the boundary tests we capture the `runJudge`
// argument the provider builds and invoke it directly with a controlled
// LLM.run mock. `shardViolationsWireSchema` (and the other named exports) stay
// real via the spread, so schema-identity assertions hold.
jest.mock(
    '@libs/code-review/infrastructure/agents/collaborators/kody-rules-sharded.judge',
    () => {
        const actual = jest.requireActual(
            '@libs/code-review/infrastructure/agents/collaborators/kody-rules-sharded.judge',
        );
        return {
            ...actual,
            judgeKodyRulesSharded: jest.fn(actual.judgeKodyRulesSharded),
        };
    },
);
const mockJudge = judgeKodyRulesSharded as jest.Mock;

// Real by default; a test swaps in a verifier that answers what it needs.
jest.mock(
    '@libs/code-review/infrastructure/agents/collaborators/kody-rule-evidence',
    () => {
        const actual = jest.requireActual(
            '@libs/code-review/infrastructure/agents/collaborators/kody-rule-evidence',
        );
        return {
            ...actual,
            kodyRuleEvidenceVerifier: jest.fn(actual.kodyRuleEvidenceVerifier),
        };
    },
);
const mockEvidenceVerifier = kodyRuleEvidenceVerifier as jest.Mock;

describe('KodyRulesAgentProvider — rule formatting and applicability', () => {
    let provider: KodyRulesAgentProvider;

    const formatRules = (rules: any[], changedFiles: any[]): string =>
        (provider as any).formatKodyRules(rules, changedFiles);

    const matches = (filePath: string, pattern: string): boolean =>
        (provider as any).matchesPathPattern(filePath, pattern);

    beforeEach(() => {
        provider = new KodyRulesAgentProvider(
            {} as any, // permissionValidationService
            {} as any, // observabilityService
        );
    });

    describe('formatKodyRules — simple rules', () => {
        it('emits a single rule with title, UUID, and description', () => {
            const rules = [
                {
                    uuid: 'aaaa-1111',
                    title: 'No console.log',
                    rule: 'Avoid console.log in production code.',
                    type: KodyRulesType.STANDARD,
                    status: 'active',
                },
            ];
            const changedFiles = [{ filename: 'src/foo.ts' }];

            const out = formatRules(rules, changedFiles);

            expect(out).toContain('Team Rules to Validate (1 rules)');
            expect(out).toContain('### Rule 1: No console.log');
            expect(out).toContain('**UUID**: `aaaa-1111`');
            expect(out).toContain(
                '**Description**: Avoid console.log in production code.',
            );
        });

        it('numbers multiple rules sequentially', () => {
            const rules = [
                {
                    uuid: 'r1',
                    title: 'Rule One',
                    rule: 'one',
                    type: KodyRulesType.STANDARD,
                    status: 'active',
                },
                {
                    uuid: 'r2',
                    title: 'Rule Two',
                    rule: 'two',
                    type: KodyRulesType.STANDARD,
                    status: 'active',
                },
                {
                    uuid: 'r3',
                    title: 'Rule Three',
                    rule: 'three',
                    type: KodyRulesType.STANDARD,
                    status: 'active',
                },
            ];

            const out = formatRules(rules, [{ filename: 'a.ts' }]);

            expect(out).toContain('### Rule 1: Rule One');
            expect(out).toContain('### Rule 2: Rule Two');
            expect(out).toContain('### Rule 3: Rule Three');
            expect(out).toContain('Team Rules to Validate (3 rules)');
        });

        it('returns empty string when no rules match changed files (path filter)', () => {
            const rules = [
                {
                    uuid: 'r-py',
                    title: 'Python only',
                    rule: 'x',
                    type: KodyRulesType.STANDARD,
                    status: 'active',
                    path: '**/*.py',
                },
            ];
            const changedFiles = [{ filename: 'src/foo.ts' }];

            const out = formatRules(rules, changedFiles);
            expect(out).toBe('');
        });

        it('includes the file scope marker for per-file rules', () => {
            const rules = [
                {
                    uuid: 'r-file',
                    title: 'File scope',
                    rule: 'x',
                    type: KodyRulesType.STANDARD,
                    status: 'active',
                    scope: KodyRulesScope.FILE,
                },
            ];
            const out = formatRules(rules, [{ filename: 'a.ts' }]);
            expect(out).toContain('**Scope**: Per-file');
        });

        it('includes the PR-level scope marker for pull-request rules', () => {
            const rules = [
                {
                    uuid: 'r-pr',
                    title: 'PR scope',
                    rule: 'every PR must have tests',
                    type: KodyRulesType.STANDARD,
                    status: 'active',
                    scope: KodyRulesScope.PULL_REQUEST,
                },
            ];
            const out = formatRules(rules, [{ filename: 'a.ts' }]);
            expect(out).toContain('**Scope**: Pull request level');
        });
    });

    describe('formatKodyRules — examples', () => {
        it('renders correct and incorrect examples as fenced code blocks', () => {
            const rules = [
                {
                    uuid: 'r-ex',
                    title: 'Naming',
                    rule: 'use camelCase',
                    type: KodyRulesType.STANDARD,
                    status: 'active',
                    examples: [
                        { isCorrect: true, snippet: 'const fooBar = 1;' },
                        { isCorrect: false, snippet: 'const foo_bar = 1;' },
                    ],
                },
            ];
            const out = formatRules(rules, [{ filename: 'a.ts' }]);

            expect(out).toContain('**Examples**:');
            expect(out).toContain('- Correct:');
            expect(out).toContain('const fooBar = 1;');
            expect(out).toContain('- Incorrect:');
            expect(out).toContain('const foo_bar = 1;');
        });
    });

    describe('formatKodyRules — external file reference', () => {
        it('says a reference file is inlined, and promises no tool to fetch it', () => {
            const rules = [
                {
                    uuid: 'r-ext',
                    title: 'External convention',
                    rule: 'follow the company guide',
                    type: KodyRulesType.STANDARD,
                    status: 'active',
                    sourcePath: 'docs/conventions.md',
                },
            ];
            const out = formatRules(rules, [{ filename: 'a.ts' }]);

            expect(out).toContain('**Reference**: `docs/conventions.md`');
            expect(out).toContain('its content is inlined with this rule');
            expect(out).not.toContain('readReference');
        });

        it('says the same for a cross-repo-shaped source path — there is no fetch either way', () => {
            const rules = [
                {
                    uuid: 'r-ext-cross',
                    title: 'Cross-repo convention',
                    rule: 'follow the company guide',
                    type: KodyRulesType.STANDARD,
                    status: 'active',
                    sourcePath: 'kodustech/design-system/docs/conventions.md',
                },
            ];
            const out = formatRules(rules, [{ filename: 'a.ts' }]);

            expect(out).toContain(
                '**Reference**: `kodustech/design-system/docs/conventions.md`',
            );
            expect(out).toContain('its content is inlined with this rule');
            expect(out).not.toContain('readReference');
        });

        it('appends the section anchor to the Reference line when sourceAnchor is set', () => {
            const rules = [
                {
                    uuid: 'r-ext-anchor',
                    title: 'External anchored convention',
                    rule: 'follow the company guide',
                    type: KodyRulesType.STANDARD,
                    status: 'active',
                    sourcePath: 'docs/conventions.md',
                    sourceAnchor: 'Naming',
                },
            ];
            const out = formatRules(rules, [{ filename: 'a.ts' }]);

            expect(out).toContain(
                '**Reference**: `docs/conventions.md` (section: Naming)',
            );
        });
    });

    describe('matchesPathPattern', () => {
        it.each([
            // Exact match
            { path: 'src/foo.ts', pattern: 'src/foo.ts', expected: true },
            // Directory prefix
            {
                path: 'src/controllers/x.ts',
                pattern: 'src/controllers/',
                expected: true,
            },
            // Single * — does not cross /
            { path: 'foo.ts', pattern: '*.ts', expected: true },
            { path: 'src/foo.ts', pattern: 'src/*.ts', expected: true },
            { path: 'src/sub/foo.ts', pattern: 'src/*.ts', expected: false },
            // Double ** — crosses /
            { path: 'src/foo.ts', pattern: '**/*.ts', expected: true },
            { path: 'src/sub/foo.ts', pattern: '**/*.ts', expected: true },
            { path: 'src/foo.py', pattern: '**/*.ts', expected: false },
            { path: 'src/sub/foo.ts', pattern: 'src/**/*.ts', expected: true },
            // Dots in the path stay literal (not regex any-char)
            {
                path: 'src.with.dots/x.ts',
                pattern: '**/x.ts',
                expected: true,
            },
            {
                path: 'srcXwithXdots/x.ts',
                pattern: 'src.with.dots/x.ts',
                expected: false, // literal dots in pattern, not regex .
            },
            // Comma-joined globs, as the repo-file importer persists them
            // (#1483): picomatch reads the comma literally, so multi-glob rules
            // matched nothing. Any glob may match, braces stay intact, and a
            // directory prefix applies per glob without leaking into siblings.
            {
                path: 'lib/e2e_sync/report.ts',
                pattern: 'src/e2e_sync/**/*.ts,lib/e2e_sync/**/*.ts',
                expected: true,
            },
            {
                path: 'src/e2e_sync/a/b.ts',
                pattern: 'src/e2e_sync/**/*.ts,lib/e2e_sync/**/*.ts',
                expected: true,
            },
            {
                path: 'app/other.ts',
                pattern: 'src/e2e_sync/**/*.ts,lib/e2e_sync/**/*.ts',
                expected: false,
            },
            { path: 'app/x.rb', pattern: '{app,lib}/**/*.rb', expected: true },
            { path: 'lib/y.rb', pattern: '{app,lib}/**/*.rb', expected: true },
            { path: 'src/deep/file.ts', pattern: 'src/,lib/', expected: true },
            { path: 'lib/x.ts', pattern: 'src/,lib/', expected: true },
            { path: 'other/x.ts', pattern: 'src/,lib/', expected: false },
            {
                path: 'src-legacy/index.ts',
                pattern: 'src/,lib/',
                expected: false,
            },
            { path: 'libx/a.ts', pattern: 'src/,lib/', expected: false },
            { path: 'other/foo.ts', pattern: 'src/**/*.ts', expected: false },
        ])(
            '$path matches $pattern → $expected',
            ({ path, pattern, expected }) => {
                expect(matches(path, pattern)).toBe(expected);
            },
        );
    });

    describe('getCategoryPrompt — composition with per-request rules', () => {
        it('includes the base rules-checking instructions when no rules are passed', () => {
            const out = (provider as any).getCategoryPrompt({
                kodyRules: [],
                changedFiles: [],
            });
            expect(out).toContain('Focus: Team Rules & Conventions');
            expect(out).not.toContain('Team Rules to Validate');
        });

        it('appends the formatted rules block when rules are passed via input', () => {
            const out = (provider as any).getCategoryPrompt({
                kodyRules: [
                    {
                        uuid: 'r1',
                        title: 'Test',
                        rule: 'x',
                        type: KodyRulesType.STANDARD,
                        status: 'active',
                    },
                ],
                changedFiles: [{ filename: 'a.ts' }],
            });
            expect(out).toContain('Focus: Team Rules & Conventions');
            expect(out).toContain('Team Rules to Validate (1 rules)');
            expect(out).toContain('### Rule 1: Test');
        });

        it('does not leak rules across calls (no shared state)', () => {
            // First call: rules present.
            (provider as any).getCategoryPrompt({
                kodyRules: [
                    {
                        uuid: 'r1',
                        title: 'LeakCheck',
                        rule: 'x',
                        type: KodyRulesType.STANDARD,
                        status: 'active',
                    },
                ],
                changedFiles: [{ filename: 'a.ts' }],
            });
            // Second call with no rules: must NOT mention the previous rule.
            const out = (provider as any).getCategoryPrompt({
                kodyRules: [],
                changedFiles: [{ filename: 'b.ts' }],
            });
            expect(out).not.toContain('LeakCheck');
            expect(out).not.toContain('Team Rules to Validate');
        });
    });

    describe('execute — short-circuits before calling LLM', () => {
        it('returns empty suggestions when no rules are provided', async () => {
            const result = await provider.execute({
                kodyRules: [],
                changedFiles: [],
            } as any);

            expect(result.suggestions).toEqual([]);
            expect(result.agentName).toBe('kodus-rules-review-agent');
            expect(result.turnsUsed).toBe(0);
        });

        it('filters out MEMORY-type rules (those are handled by other agents)', async () => {
            const result = await provider.execute({
                kodyRules: [
                    {
                        uuid: 'mem-1',
                        title: 'memory only',
                        rule: 'x',
                        type: KodyRulesType.MEMORY,
                        status: 'active',
                    },
                ],
                changedFiles: [{ filename: 'a.ts' }],
            } as any);

            // Only MEMORY rule → after filter, nothing applicable → empty result
            expect(result.suggestions).toEqual([]);
            expect(result.turnsUsed).toBe(0);
        });

        it('filters out inactive rules', async () => {
            const result = await provider.execute({
                kodyRules: [
                    {
                        uuid: 'inactive-1',
                        title: 'disabled',
                        rule: 'x',
                        type: KodyRulesType.STANDARD,
                        status: 'inactive',
                    },
                ],
                changedFiles: [{ filename: 'a.ts' }],
            } as any);

            expect(result.suggestions).toEqual([]);
        });
    });
});

// ── end-to-end wiring of the sharded execute() (#1449) ───────────────────────
// Drives the REAL execute() — model resolution, BYOK runner construction, the
// mechanical/semantic split, the sharded judge, and the merge through
// mapAgentFindings — with the LLM mocked at the builder boundary. Catches
// provider wiring bugs without a live model or a Nest bootstrap.
describe('KodyRulesAgentProvider.execute — sharded end-to-end (#1449)', () => {
    // Chainable builder mock: config methods return `this`; execute() returns
    // the next canned response (one per shard call).
    function makeProvider(responses: any[]) {
        let i = 0;
        mockRunStructuredReviewCall.mockReset();
        mockRunStructuredReviewCall.mockImplementation(
            async () => responses[i++] ?? { violations: [] },
        );
        const provider = new KodyRulesAgentProvider(
            {
                // model-factory routes the run's model through the per-task slot
                // entry point; no BYOK → undefined slot → LLM.run's managed default.
                resolveTaskSlot: jest.fn(async () => undefined),
            } as any, // permission (system model)
            {} as any, // observability (unused — runStructuredReviewCall mocked)
        );
        return { provider, judge: mockRunStructuredReviewCall };
    }

    const input = (over: any = {}) => ({
        prNumber: 1,
        organizationAndTeamData: {
            organizationId: '11111111-1111-1111-1111-111111111111',
            teamId: '22222222-2222-2222-2222-222222222222',
        },
        changedFiles: [
            {
                filename: 'src/a.ts',
                patchWithLinesStr: '10 +console.log(1)\n11 +const x: any = 2',
                patch: '10 +console.log(1)\n11 +const x: any = 2',
            },
        ],
        remoteCommands: undefined,
        prTitle: 'test',
        prBody: '',
        ...over,
    });

    it('surfaces a partial review when a rule needs repository evidence and the sandbox is unavailable', async () => {
        const { provider } = makeProvider([
            {
                violations: [
                    {
                        ruleId: 1,
                        suggestionContent:
                            'Missing implementation in another file',
                        needsRepositoryEvidence: true,
                        relevantLinesStart: 10,
                        relevantLinesEnd: 10,
                    },
                ],
            },
        ]);
        const out = await provider.execute(
            input({
                kodyRules: [
                    {
                        uuid: 'cross-file',
                        title: 'Implementation',
                        rule: 'Verify the implementation',
                        scope: KodyRulesScope.FILE,
                        status: 'active',
                        severity: 'high',
                    },
                ],
            }) as any,
        );
        expect(out.suggestions).toHaveLength(0);
        expect(out.warnings).toContainEqual(
            expect.objectContaining({ kind: 'KODY_RULES_PARTIAL' }),
        );
    });

    it('reports a candidate skipped after the evidence budget separately from failed checks', async () => {
        const { provider, judge } = makeProvider([]);
        const candidate = {
            ruleId: 1,
            suggestionContent: 'Missing issue in title',
        };
        const clock = jest.spyOn(Date, 'now');
        let now = Date.now();
        clock.mockImplementation(() => now);
        try {
            let active = 0;
            let peak = 0;
            judge
                .mockResolvedValueOnce({
                    violations: Array(15).fill(candidate),
                })
                .mockImplementation(async () => {
                    peak = Math.max(peak, ++active);
                    await new Promise((resolve) => setImmediate(resolve));
                    now += 180_001;
                    active--;
                    return { verdict: 'satisfied' };
                });
            const out = await provider.execute(
                input({
                    kodyRules: [
                        {
                            uuid: 'title-rule',
                            title: 'Issue in title',
                            rule: 'Include the issue in the PR title',
                            scope: KodyRulesScope.PULL_REQUEST,
                            status: 'active',
                            severity: 'high',
                        },
                    ],
                }) as any,
            );
            expect(peak).toBe(4);
            expect(judge).toHaveBeenCalledTimes(5);
            expect(out.suggestions).toHaveLength(0);
            expect(out.evidenceSkipped).toBe(11);
            expect(
                out.warnings?.filter((w) => w.kind === 'KODY_RULES_PARTIAL'),
            ).toEqual([
                expect.objectContaining({
                    reason: 'evidence_deadline',
                    detail: expect.stringContaining('11 Kody Rules candidate'),
                }),
            ]);
        } finally {
            clock.mockRestore();
        }
    });

    it('semantic path: judge violations become tagged CodeSuggestions', async () => {
        const { provider } = makeProvider([
            {
                violations: [
                    {
                        ruleId: 1, // → the shard's only rule: no-any
                        relevantLinesStart: 11,
                        relevantLinesEnd: 11,
                        existingCode: 'const x: any = 2',
                        suggestionContent: 'avoid any',
                        oneSentenceSummary: 'no any',
                    },
                ],
            },
        ]);
        const out = await provider.execute(
            input({
                kodyRules: [
                    {
                        uuid: 'no-any',
                        title: 'no any',
                        rule: 'do not use any',
                        status: 'active',
                        severity: 'high',
                        path: '**/*.ts',
                    },
                ],
            }) as any,
        );
        expect(out.suggestions).toHaveLength(1);
        expect((out.suggestions[0] as any).brokenKodyRulesIds).toEqual([
            'no-any',
        ]);
        expect(out.suggestions[0].relevantFile).toBe('src/a.ts');
    });

    // QA on #2420 (Failed 5): a file-scoped PR-title rule the shard model
    // anchors to a line (the issue's own case) was withheld as
    // unsupported_citation, so the PR got no comment for it.
    it.each([
        ['PR title', 0, { relevantFile: 'qa2420/CheckinReport.cs' }, 1],
        // A lined claim the judge places in code it never read stays out.
        ['qa2420/CheckinReport.cs', 5, undefined, 0],
    ])(
        'a lined title finding judged at %s:%i',
        async (path, line, expected, count) => {
            // The source collection read the file, as on live Azure PR 236.
            const runner = jest
                .spyOn(AiSdkAgentRunner.prototype, 'run')
                .mockImplementation(
                    async (_spec: any, _input: any, ctx: any) => {
                        ctx.services.readEvidence.push({
                            path: 'qa2420/CheckinReport.cs',
                            content: '1: using System;',
                        });
                        return {
                            status: 'completed',
                            steps: [],
                            artifacts: [],
                        } as never;
                    },
                );
            try {
                const { provider } = makeProvider([
                    {
                        violations: [
                            {
                                ruleId: 1,
                                relevantLinesStart: 1,
                                relevantLinesEnd: 1,
                                existingCode: 'using System;',
                                suggestionContent:
                                    'The PR title "update" does not start with the required [qa2420-file] prefix.',
                            },
                        ],
                    },
                    {
                        rationale: 'The title is "update".',
                        regressionCoverageClaim: false,
                        existingRegressionPath: '',
                        existingRegressionLine: 0,
                        verdict: 'violated',
                        path,
                        line,
                    },
                ]);
                const out = await provider.execute(
                    input({
                        prTitle: 'update',
                        changedFiles: [
                            {
                                filename: 'qa2420/CheckinReport.cs',
                                patch: '1 +using System;',
                                patchWithLinesStr: '1 +using System;',
                            },
                        ],
                        remoteCommands: { read: async () => '' },
                        repoLookup: {
                            available: true,
                            unavailableReason: '',
                            grep: async () => '',
                            read: async () => '',
                            exists: async () => true,
                            probe: async () => {},
                        },
                        kodyRules: [
                            {
                                uuid: 'qa2420-E',
                                title: 'QA2420 PR title (file scope)',
                                rule: 'The PR title must start with [qa2420-file].',
                                scope: KodyRulesScope.FILE,
                                status: 'active',
                                severity: 'high',
                                path: 'qa2420/**',
                            },
                        ],
                    }) as any,
                );
                expect(out.suggestions).toHaveLength(count);
                if (expected) {
                    expect(out.suggestions[0]).toMatchObject(expected);
                    expect(
                        out.suggestions[0].relevantLinesStart,
                    ).toBeUndefined();
                    expect(out.suggestions[0].relevantLinesEnd).toBeUndefined();
                    expect(out.suggestions[0].existingCode).toBeUndefined();
                }
            } finally {
                runner.mockRestore();
            }
        },
    );

    // The repeat check at the end of the review owns repeats and reversals
    // against the whole history; the shards no longer read it.
    it('does not send prior-round decisions to the sharded judge', async () => {
        const { provider } = makeProvider([{ violations: [] }]);
        const previousDecisions = [
            {
                suggestionId: 'sug-1',
                relevantFile: 'src/a.ts',
                suggestionContent: 'Use const instead of let.',
                label: 'bug',
                outcome: 'implemented' as const,
                decidedAt: '2026-01-01T00:00:00.000Z',
            },
        ];
        await provider.execute(
            input({
                kodyRules: [
                    {
                        uuid: 'no-any',
                        title: 'no any',
                        rule: 'do not use any',
                        status: 'active',
                        severity: 'high',
                        path: '**/*.ts',
                    },
                ],
                previousDecisions,
            }) as any,
        );
        const lastCall =
            mockJudge.mock.calls[mockJudge.mock.calls.length - 1][0];
        expect(lastCall).not.toHaveProperty('previousDecisions');
    });

    // #2509: the provider's mechanical-atom filter reads the review unit, not the
    // rule's uuid. The atoms of one rule share that uuid, so a uuid-keyed read
    // sends an atom whose own detector fired nowhere into the sweep.
    it('judges only the atom whose own detector fired', async () => {
        const { provider } = makeProvider([{ violations: [] }]);
        const atom = (over: any) => ({
            uuid: 'parent-1',
            title: 'atom',
            rule: 'condition',
            status: 'active',
            severity: 'high',
            path: '**/*.ts',
            ...over,
        });
        const units = [
            atom({
                reviewUnitId: 'parent-1-atom-1',
                parentTitle: 'Parent rule',
                title: 'Console log',
                detector: { type: 'regex', pattern: 'console\\.log' },
            }),
            atom({
                reviewUnitId: 'parent-1-atom-2',
                parentTitle: 'Parent rule',
                title: 'No debugger',
                detector: { type: 'regex', pattern: '\\bdebugger\\b' },
            }),
            atom({
                reviewUnitId: 'parent-1-atom-3',
                parentTitle: 'Parent rule',
                title: 'No eval',
            }),
        ];

        await provider.execute(input({ kodyRules: units }) as any);

        const sent = mockJudge.mock.calls[mockJudge.mock.calls.length - 1][0];
        // The atom with no detector is semantic, so it always goes in (the
        // semantic half is listed first). The `\bdebugger\b` atom fired nowhere
        // in src/a.ts and must not.
        expect(sent.rules.map((rule: any) => rule.reviewUnitId).sort()).toEqual(
            ['parent-1-atom-1', 'parent-1-atom-3'],
        );
    });

    // #2508: a rule decomposed into atoms reaches the provider as one unit per
    // atom, all carrying the parent's uuid and sourcePath.
    it('keeps the references that loaded and warns with the review when the other source fails', async () => {
        const { provider } = makeProvider([{ violations: [] }]);
        const warn = jest.fn();
        (provider as any).shardLogger = { warn, log: jest.fn() };
        jest.spyOn(
            provider as any,
            'loadContextOsReferences',
        ).mockRejectedValue(new Error('boom'));
        const read = jest.fn().mockResolvedValue('# the convention');

        await provider.execute(
            input({
                kodyRules: [
                    {
                        uuid: 'r1',
                        title: 't',
                        rule: 'r',
                        status: 'active',
                        path: '**/*.ts',
                        sourcePath: 'CLAUDE.md',
                    },
                ],
                remoteCommands: { read },
            }) as any,
        );

        const lastCall =
            mockJudge.mock.calls[mockJudge.mock.calls.length - 1][0];
        // The source file still reaches the judge; only the failed half is lost.
        expect([...lastCall.references.keys()]).toEqual(['r1']);
        expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({
                message: expect.stringContaining(
                    'Context OS reference load failed',
                ),
                metadata: expect.objectContaining({
                    organizationAndTeamData: input().organizationAndTeamData,
                    prNumber: 1,
                }),
            }),
        );
    });

    it('reads a rule source file once and hands it to the judge as a reference, not as rule text', async () => {
        const { provider } = makeProvider([{ violations: [] }]);
        const read = jest.fn().mockResolvedValue('# the convention');
        const atoms = Array.from({ length: 12 }, (_, i) => ({
            uuid: 'parent',
            title: `atom ${i}`,
            rule: `spec ${i}`,
            status: 'active',
            severity: 'high',
            path: '**/*.ts',
            sourcePath: 'CLAUDE.md',
        }));

        await provider.execute(
            input({ kodyRules: atoms, remoteCommands: { read } }) as any,
        );

        expect(read).toHaveBeenCalledTimes(1);
        const lastCall =
            mockJudge.mock.calls[mockJudge.mock.calls.length - 1][0];
        expect(lastCall.rules.map((r: any) => r.rule)).toEqual(
            atoms.map((a) => a.rule),
        );
        expect(lastCall.references.get('parent')).toEqual([
            {
                source: 'rule-source',
                filePath: 'CLAUDE.md',
                content: '# the convention',
            },
        ]);
    });

    it('logs the references the judge printed with the review they belong to', async () => {
        const { provider } = makeProvider([{ violations: [] }]);
        const log = jest.fn();
        (provider as any).shardLogger = { warn: jest.fn(), log };
        const read = jest.fn().mockResolvedValue('# the convention');
        const atoms = Array.from({ length: 12 }, (_, i) => ({
            uuid: 'parent',
            title: `atom ${i}`,
            rule: `spec ${i}`,
            status: 'active',
            severity: 'high',
            path: '**/*.ts',
            sourcePath: 'CLAUDE.md',
        }));

        await provider.execute(
            input({ kodyRules: atoms, remoteCommands: { read } }) as any,
        );

        expect(log).toHaveBeenCalledWith(
            expect.objectContaining({
                message: expect.stringContaining(
                    'printed 1 reference file(s) across 1 shard(s); per-rule inlining would have printed 12',
                ),
                metadata: expect.objectContaining({
                    organizationAndTeamData: input().organizationAndTeamData,
                    prNumber: 1,
                    shards: 1,
                    entries: 1,
                    perUnitCopies: 12,
                }),
            }),
        );
    });

    // ── language resolution + forwarding (customer-reported) ──────────
    // The sharded judge's system prompts have zero language templating on
    // their own; execute() must resolve `input.languageResultPrompt` via the
    // SAME `resolveLanguageLabel` helper the other review agents use
    // (prompt-builder.ts) and forward it into the shard user prompt that
    // `runStructuredReviewCall` receives as `user`.
    it('resolves languageResultPrompt and forwards a respond-in-language instruction to the shard prompt', async () => {
        const { provider } = makeProvider([{ violations: [] }]);
        await provider.execute(
            input({
                languageResultPrompt: 'pt-BR',
                kodyRules: [
                    {
                        uuid: 'no-any',
                        title: 'no any',
                        rule: 'do not use any',
                        status: 'active',
                        severity: 'high',
                        path: '**/*.ts',
                    },
                ],
            }) as any,
        );
        expect(mockRunStructuredReviewCall).toHaveBeenCalledTimes(1);
        const call = mockRunStructuredReviewCall.mock.calls[0][0];
        expect(call.user).toContain('Respond in');
        expect(call.user.toLowerCase()).toContain('portuguese');
    });

    // #2831 review: a cancelled review stops its shard calls, including the
    // rate-limit windows they wait.
    it("hands the review's cancellation to the shard call", async () => {
        const { provider } = makeProvider([{ violations: [] }]);
        const review = new AbortController();
        await provider.execute(
            input({
                parentSignal: review.signal,
                kodyRules: [
                    {
                        uuid: 'no-any',
                        title: 'no any',
                        rule: 'do not use any',
                        status: 'active',
                        severity: 'high',
                        path: '**/*.ts',
                    },
                ],
            }) as any,
        );
        expect(mockRunStructuredReviewCall.mock.calls[0][0].signal).toBe(
            review.signal,
        );
    });

    it('does NOT add a language instruction when languageResultPrompt is absent (no regression)', async () => {
        const { provider } = makeProvider([{ violations: [] }]);
        await provider.execute(
            input({
                kodyRules: [
                    {
                        uuid: 'no-any',
                        title: 'no any',
                        rule: 'do not use any',
                        status: 'active',
                        severity: 'high',
                        path: '**/*.ts',
                    },
                ],
            }) as any,
        );
        expect(mockRunStructuredReviewCall).toHaveBeenCalledTimes(1);
        const call = mockRunStructuredReviewCall.mock.calls[0][0];
        expect(call.user).not.toContain('Respond in');
    });

    // ── #1831: the detector routes, it does not publish ──────────────────────
    // It used to emit a finding per regex hit with no LLM anywhere in the path.
    // Measured on 40 real polyglot PRs, one Ruby-scoped rule published 614
    // comments that way and not one was a true violation; in production the
    // path rejected at 44.6% thumbs-down against the judge's 6.2%.

    const mechanicalRule = {
        uuid: 'no-console',
        title: 'no console',
        rule: 'no console.log',
        status: 'active',
        severity: 'high',
        path: '**/*.ts',
        detector: {
            type: 'regex',
            pattern: 'console\\.(log|warn|error)\\(',
        },
    };

    it('mechanical path: a detector hit is CONFIRMED by the judge before it ships', async () => {
        const { provider, judge } = makeProvider([
            {
                violations: [
                    {
                        ruleId: 1,
                        relevantLinesStart: 10,
                        existingCode: 'console.log(1)',
                        suggestionContent: 'use the logger',
                        oneSentenceSummary: 'no console',
                    },
                ],
            },
        ]);
        const out = await provider.execute(
            input({ kodyRules: [mechanicalRule] }) as any,
        );
        expect(judge).toHaveBeenCalledTimes(1);
        expect(out.suggestions).toHaveLength(1);
        expect((out.suggestions[0] as any).brokenKodyRulesIds).toEqual([
            'no-console',
        ]);
        expect(out.suggestions[0].relevantLinesStart).toBe(10);
    });

    it('mechanical path: a detector hit the judge REJECTS never reaches the PR', async () => {
        // The whole point. The regex matched, the judge looked at the file and
        // said no — e.g. the line is a comment, or JS embedded in an .erb, or
        // SQL inside a heredoc. Before #1831 this shipped regardless.
        const { provider, judge } = makeProvider([{ violations: [] }]);
        const out = await provider.execute(
            input({ kodyRules: [mechanicalRule] }) as any,
        );
        expect(judge).toHaveBeenCalledTimes(1);
        expect(out.suggestions).toHaveLength(0);
    });

    it('mechanical path: the shard prompt offers the hit as a candidate to reject, not as a finding', async () => {
        const { provider, judge } = makeProvider([{ violations: [] }]);
        await provider.execute(input({ kodyRules: [mechanicalRule] }) as any);
        const user = judge.mock.calls[0][0].user as string;
        expect(user).toContain('<Candidates>');
        expect(user).toContain('rule [1] -> line(s) 10');
        // Anti-rubber-stamp: the model must be told the pre-filter is blind and
        // that rejecting is a normal outcome. Without this the confirmation
        // step degrades into a confirmation bias.
        expect(user).toContain('QUESTION, not a finding');
        expect(user).toMatch(/Rejecting candidates is the normal outcome/);
    });

    it('mechanical path: a detector that matches nothing costs no LLM call at all', async () => {
        // The cost argument for T0 survives the fix: files the regex did not hit
        // never reach a model, so a precise detector is still nearly free.
        const { provider, judge } = makeProvider([]);
        const out = await provider.execute(
            input({
                kodyRules: [
                    {
                        ...mechanicalRule,
                        detector: { type: 'regex', pattern: 'debugger' },
                    },
                ],
            }) as any,
        );
        expect(judge).not.toHaveBeenCalled();
        expect(out.suggestions).toHaveLength(0);
    });

    it('mixed: mechanical and semantic rules share ONE shard for the file', async () => {
        // Both rules apply to src/a.ts and the detector fired there, so they are
        // batched into a single call — the mechanical rule rides along on a
        // shard the semantic rule was paying for anyway.
        const { provider, judge } = makeProvider([
            {
                violations: [
                    {
                        ruleId: 2, // no-any
                        relevantLinesStart: 11,
                        suggestionContent: 'avoid any',
                        oneSentenceSummary: 'no any',
                    },
                    {
                        ruleId: 1, // no-console, confirmed from the candidate
                        relevantLinesStart: 10,
                        suggestionContent: 'use the logger',
                        oneSentenceSummary: 'no console',
                    },
                ],
            },
        ]);
        const out = await provider.execute(
            input({
                kodyRules: [
                    {
                        uuid: 'no-console',
                        title: 'no console',
                        rule: 'no console.log',
                        status: 'active',
                        severity: 'high',
                        path: '**/*.ts',
                        detector: {
                            type: 'regex',
                            pattern: 'console\\.(log|warn|error)\\(',
                        },
                    },
                    {
                        uuid: 'no-any',
                        title: 'no any',
                        rule: 'do not use any',
                        status: 'active',
                        severity: 'high',
                        path: '**/*.ts',
                    },
                ],
            }) as any,
        );
        expect(judge).toHaveBeenCalledTimes(1); // one shard, both rules
        const ids = out.suggestions
            .map((s: any) => s.brokenKodyRulesIds?.[0])
            .sort();
        expect(ids).toEqual(['no-any', 'no-console']);
    });

    // ── total shard failure escalates (matrix-gaps item 10) ──────────────────
    // When EVERY judge shard errors (e.g. an OpenAI-strict wire-schema 400 that
    // 400s every shard identically), the review used to complete "successfully"
    // with 0 findings and only warn logs — a green review that evaluated none
    // of its semantic rules (§2.1 of the retro). The provider now throws so the
    // orchestrator's allSettled marks it PARTIAL_ERROR.
    it('throws when ALL judge shards fail (no silent 0-finding review)', async () => {
        const { provider } = makeProvider([]);
        // Every shard call rejects → shardsErrored === shardsRun.
        mockRunStructuredReviewCall.mockReset();
        mockRunStructuredReviewCall.mockRejectedValue(
            new Error('HTTP 400 structured outputs: required mismatch'),
        );

        await expect(
            provider.execute(
                input({
                    kodyRules: [
                        {
                            uuid: 'no-any',
                            title: 'no any',
                            rule: 'do not use any',
                            status: 'active',
                            severity: 'high',
                            path: '**/*.ts',
                        },
                    ],
                }) as any,
            ),
            // The message reaches the PR logs UI and the check text, so it
            // reads as user-facing copy — the internal rationale for failing
            // loudly lives in a comment at the throw site, not in the string.
        ).rejects.toThrow(/Kody Rules could not be evaluated: all 1 rule/i);
    });

    // A PARTIAL shard failure must NOT escalate — the surviving shard's finding
    // still ships. Guards against over-aggressively failing a mostly-fine review.
    // It must ALSO be observable: a silent partial degrade is the exact "one
    // shard dead while the other posts" shape of the wire-schema regression
    // (matrix-gaps item 8), so the provider emits a structured WARN with the
    // shard counts — assert both the survival AND the alert here.
    it('does NOT throw but WARNS with shard counts when only some shards fail (degrades to survivors, observably)', async () => {
        const { provider } = makeProvider([]);
        // Spy the shard logger so we can assert the partial degrade is surfaced,
        // not swallowed into an info line.
        const warnSpy = jest
            .spyOn((provider as any).shardLogger, 'warn')
            .mockImplementation(() => undefined);

        let call = 0;
        mockRunStructuredReviewCall.mockReset();
        // Two files → two file shards. First rejects, second returns a finding.
        mockRunStructuredReviewCall.mockImplementation(async () => {
            call++;
            if (call === 1) throw new Error('one shard down');
            return {
                violations: [
                    {
                        ruleId: 1,
                        relevantLinesStart: 11,
                        suggestionContent: 'avoid any',
                        oneSentenceSummary: 'no any',
                    },
                ],
            };
        });

        const out = await provider.execute(
            input({
                changedFiles: [
                    { filename: 'src/a.ts', patch: '11 +const x: any = 2' },
                    { filename: 'src/b.ts', patch: '11 +const y: any = 3' },
                ],
                kodyRules: [
                    {
                        uuid: 'no-any',
                        title: 'no any',
                        rule: 'do not use any',
                        status: 'active',
                        severity: 'high',
                        path: '**/*.ts',
                    },
                ],
            }) as any,
        );

        // Survived: the second shard's finding shipped, no throw.
        expect(out.suggestions.length).toBeGreaterThanOrEqual(1);
        // A retry of this commit must not reuse these rules (#2412).
        expect(out).toMatchObject({ shardsRun: 2, shardsErrored: 1 });

        // Observable: exactly one PARTIAL-degrade warn carrying the shard
        // accounting so it's alertable per-execution (not buried in the info
        // done-line). The judge also warns per failed shard about the root
        // cause — filter to the provider's aggregate PARTIAL signal.
        const partialWarns = warnSpy.mock.calls.filter((c) =>
            /PARTIAL judge-shard failure/i.test((c[0] as any)?.message ?? ''),
        );
        expect(partialWarns).toHaveLength(1);
        const warnArg = partialWarns[0][0] as any;
        expect(warnArg.metadata).toMatchObject({
            shardsRun: 2,
            shardsErrored: 1,
            shardsSucceeded: 1,
        });

        // Recorded on the run too, so the dashboard and the doctor see that
        // some rules were not applied (#2066).
        const partial = (out.warnings ?? []).find(
            (w) => w.kind === 'KODY_RULES_PARTIAL',
        );
        expect(partial).toMatchObject({
            reason: 'judge_shard_failed',
            detail: expect.stringContaining('1 of 2 Kody Rules check(s)'),
        });
    });

    // Every shard calls the same model: once the provider refuses it for a
    // reason no retry fixes, the rest are skipped, and the refusal is logged
    // where the review's ids are (Nov 2026: 14k such shard calls in a day).
    it('stops calling a provider that refused the review and logs it with the PR', async () => {
        const { provider } = makeProvider([]);
        const warnSpy = jest
            .spyOn((provider as any).shardLogger, 'warn')
            .mockImplementation(() => undefined);
        const { APICallError } = jest.requireActual('ai');
        mockRunStructuredReviewCall.mockReset();
        mockRunStructuredReviewCall.mockRejectedValue(
            new APICallError({
                message: 'Incorrect API key provided',
                url: 'https://provider.example/v1/chat',
                requestBodyValues: {},
                statusCode: 401,
                responseBody:
                    '{"error":{"message":"Incorrect API key provided"}}',
                isRetryable: false,
            }),
        );
        const rule = {
            uuid: 'no-any',
            title: 'no any',
            rule: 'do not use any',
            status: 'active',
            severity: 'high',
            path: '**/*.ts',
        };

        await expect(
            provider.execute(
                input({
                    prNumber: 4242,
                    changedFiles: Array.from({ length: 12 }, (_, n) => ({
                        filename: `src/f${n}.ts`,
                        patch: `11 +const v${n}: any = 1`,
                    })),
                    kodyRules: [rule],
                }) as any,
            ),
        ).rejects.toHaveProperty(
            'message',
            'Kody Rules could not be evaluated: all 12 rule check(s) failed to run. Your Kody Rules were not applied to this PR.',
        );

        // The leader fails, then the sibling it handed the lead to: two refusals
        // in a row, and the other ten are skipped instead of called.
        expect(mockRunStructuredReviewCall).toHaveBeenCalledTimes(2);
        const refusals = warnSpy.mock.calls.filter(
            (c) =>
                (c[0] as any)?.message ===
                '[kody-rules] the model provider refused PR#4242 (AUTH_INVALID); the remaining shards were skipped instead of called',
        );
        expect(refusals).toHaveLength(1);
        expect((refusals[0][0] as any).metadata).toEqual({
            organizationAndTeamData: {
                organizationId: '11111111-1111-1111-1111-111111111111',
                teamId: '22222222-2222-2222-2222-222222222222',
            },
            prNumber: 4242,
            category: 'AUTH_INVALID',
            shardsRun: 12,
            shardsErrored: 12,
        });
    });

    // The healthy path must stay quiet: no partial-degrade warn when every
    // shard succeeds (guards against a noisy false alert on green reviews).
    it('does NOT warn about partial failure when all shards succeed', async () => {
        const { provider } = makeProvider([
            {
                violations: [
                    {
                        ruleId: 1,
                        relevantLinesStart: 11,
                        suggestionContent: 'avoid any',
                        oneSentenceSummary: 'no any',
                    },
                ],
            },
        ]);
        const warnSpy = jest
            .spyOn((provider as any).shardLogger, 'warn')
            .mockImplementation(() => undefined);

        const out = await provider.execute(
            input({
                kodyRules: [
                    {
                        uuid: 'no-any',
                        title: 'no any',
                        rule: 'do not use any',
                        status: 'active',
                        severity: 'high',
                        path: '**/*.ts',
                    },
                ],
            }) as any,
        );

        const partialWarns = warnSpy.mock.calls.filter((c) =>
            /PARTIAL judge-shard failure/i.test((c[0] as any)?.message ?? ''),
        );
        expect(partialWarns).toHaveLength(0);
        expect(
            (out.warnings ?? []).some((w) => w.kind === 'KODY_RULES_PARTIAL'),
        ).toBe(false);
        expect(out).toMatchObject({
            shardsRun: 1,
            shardsErrored: 0,
            evidenceSkipped: 0,
        });
    });
});

describe('KodyRulesAgentProvider — Context OS reference loading', () => {
    const makeInput = () => ({
        prNumber: 7,
        organizationAndTeamData: {
            organizationId: 'org-1',
            teamId: 'team-1',
        },
        repositoryId: 'repo-1',
        repositoryFullName: 'owner/repo',
        baseBranch: 'main',
    });

    const makeProvider = (loader?: any) => {
        // 5-arg constructor (promptRunnerService was removed with the LangChain
        // exit): permission, observability, documentationSearch, byokErrorCounter,
        // externalReferenceLoaderService.
        const p = new KodyRulesAgentProvider(
            {} as any, // permissionValidationService
            {} as any, // observabilityService
            undefined, // documentationSearchService
            undefined, // byokErrorCounter
            loader, // externalReferenceLoaderService
        );
        // Swap the real structured logger for spies.
        (p as any).shardLogger = { warn: jest.fn(), log: jest.fn() };
        return p;
    };

    const call = (p: any, rules: any[], input: any) =>
        (p as any).loadContextOsReferences(rules, input);

    const resolved = (entries: Array<[string, any[]]>) => ({
        loadReferencesForRules: jest.fn().mockResolvedValue({
            referencesMap: new Map(entries),
            mcpResultsMap: new Map(),
        }),
    });

    it('returns the resolved files per rule, leaves the rule text alone, and does NOT warn', async () => {
        const loader = resolved([
            ['r1', [{ filePath: 'CLAUDE.md', content: 'the convention' }]],
        ]);
        const p = makeProvider(loader);
        const rules = [
            { uuid: 'r1', contextReferenceId: 'ctx', title: 't', rule: 'base' },
        ];

        const index = await call(p, rules, makeInput());

        expect(index.get('r1')).toEqual([
            {
                source: 'context-os',
                filePath: 'CLAUDE.md',
                content: 'the convention',
            },
        ]);
        expect(rules[0].rule).toBe('base');
        expect((p as any).shardLogger.warn).not.toHaveBeenCalled();
    });

    // A rule decomposed into atoms reaches here as one unit per atom, all
    // carrying the parent's uuid (#2508). One load per rule, not per atom.
    it('sends each rule to the loader once, however many units share its uuid', async () => {
        const loader = resolved([]);
        const p = makeProvider(loader);
        const atoms = Array.from({ length: 12 }, (_, i) => ({
            uuid: 'parent',
            contextReferenceId: 'ctx',
            title: `atom ${i}`,
            rule: `spec ${i}`,
        }));

        await call(p, atoms, makeInput());

        const passed = loader.loadReferencesForRules.mock.calls[0][0];
        expect(passed).toHaveLength(1);
        expect(passed[0].uuid).toBe('parent');
    });

    it('names the repository only for a file outside the pull request repository', async () => {
        const loader = resolved([
            [
                'r1',
                [
                    {
                        filePath: 'docs/a.md',
                        content: 'ours',
                        repositoryId: 'repo-1',
                        repositoryName: 'repo',
                    },
                    {
                        filePath: 'docs/a.md',
                        content: 'theirs',
                        repositoryId: 'repo-2',
                        repositoryName: 'design-system',
                    },
                ],
            ],
        ]);
        const p = makeProvider(loader);

        const index = await call(
            p,
            [{ uuid: 'r1', contextReferenceId: 'ctx', title: 't', rule: 'b' }],
            makeInput(),
        );

        expect(index.get('r1').map((r: any) => r.repository)).toEqual([
            undefined,
            'design-system',
        ]);
    });

    it('WARNS (with organizationId) when a contextReferenceId rule resolves ZERO references', async () => {
        const p = makeProvider(resolved([]));
        const rules = [
            { uuid: 'r1', contextReferenceId: 'ctx', title: 't', rule: 'base' },
        ];

        const index = await call(p, rules, makeInput());

        expect(index.size).toBe(0);
        const warn = (p as any).shardLogger.warn as jest.Mock;
        expect(warn).toHaveBeenCalledTimes(1);
        const entry = warn.mock.calls[0][0];
        expect(entry.metadata.ruleUuids).toEqual(['r1']);
        expect(entry.metadata.organizationAndTeamData).toEqual(
            makeInput().organizationAndTeamData,
        );
    });

    it('sends ONLY rules with a contextReferenceId to the loader (pre-filter)', async () => {
        const loader = resolved([]);
        const p = makeProvider(loader);
        const rules = [
            { uuid: 'r1', contextReferenceId: 'ctx', title: 't', rule: 'a' },
            { uuid: 'r2', title: 't', rule: 'b' }, // no contextReferenceId
        ];

        await call(p, rules, makeInput());

        expect(loader.loadReferencesForRules).toHaveBeenCalledTimes(1);
        const passed = loader.loadReferencesForRules.mock.calls[0][0];
        expect(passed).toHaveLength(1);
        expect(passed[0].uuid).toBe('r1');
    });

    it('skips the loader entirely when no rule carries a contextReferenceId', async () => {
        const loader = { loadReferencesForRules: jest.fn() };
        const p = makeProvider(loader);

        const index = await call(
            p,
            [{ uuid: 'r1', title: 't', rule: 'a' }],
            makeInput(),
        );

        expect(index.size).toBe(0);
        expect(loader.loadReferencesForRules).not.toHaveBeenCalled();
    });

    it('degrades (warns with organizationId) when the loader throws', async () => {
        const loader = {
            loadReferencesForRules: jest
                .fn()
                .mockRejectedValue(new Error('boom')),
        };
        const p = makeProvider(loader);
        const rules = [
            { uuid: 'r1', contextReferenceId: 'ctx', title: 't', rule: 'base' },
        ];

        const index = await call(p, rules, makeInput());

        expect(index.size).toBe(0);
        const warn = (p as any).shardLogger.warn as jest.Mock;
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0].metadata.organizationAndTeamData).toEqual(
            makeInput().organizationAndTeamData,
        );
    });

    it('is a no-op when the loader service is not wired', async () => {
        const p = makeProvider(undefined);
        const rules = [
            { uuid: 'r1', contextReferenceId: 'ctx', title: 't', rule: 'base' },
        ];

        const index = await call(p, rules, makeInput());

        expect(index.size).toBe(0);
        expect((p as any).shardLogger.warn).not.toHaveBeenCalled();
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// LLM.run I/O CONTRACT MATRIX — kody-rules-agent.provider.ts
//
// The single LLM.run site in this file is the `runJudge` closure (execute(),
// lines ~201-222): it calls
//     LLM.run({ byokConfig, schema: shardViolationsWireSchema, system, user,
//               runName, organizationId, attrs })
// and extracts the payload with the ONE line of parse logic in this file:
//     return ((parsed as any)?.violations ?? []) as RawShardViolation[];   // L220
//
// Declared schema D = `{ violations: RawShardViolation[] }`. The deep parse /
// repair / strict-vs-fallback json gate all live DOWNSTREAM in
// runStructuredReviewCall + structured-output-repair + structured-output-gate
// (mocked here). So at THIS boundary the contract is:
//   - request assembly: exact args/schema/system/user/byokConfig/attrs threading
//   - envelope extraction: `parsed?.violations ?? []` — recover the array, or
//     return [] for anything else
//   - fail-safe via execute()'s per-shard degrade.
// ─────────────────────────────────────────────────────────────────────────────

const RULE_UUID = 'rule-1';

function makeSlot(provider: string) {
    // Minimal NormalizedModel-shaped slot: getModelName only reads
    // provider+model; `fallback: undefined` makes runWithModelFailover a single
    // pass-through so exactly one runStructuredReviewCall lands.
    return { provider, model: 'test-model', fallback: undefined } as any;
}

function makeBoundaryProvider(slotProvider?: string) {
    const resolveTaskSlot = jest.fn(async () =>
        slotProvider ? makeSlot(slotProvider) : undefined,
    );
    return new KodyRulesAgentProvider(
        { resolveTaskSlot } as any, // permissionValidationService
        {} as any, // observabilityService
    );
}

function boundaryInput(over: any = {}) {
    return {
        prNumber: 42,
        organizationAndTeamData: {
            organizationId: 'org-xyz',
            teamId: 'team-1',
        },
        changedFiles: [{ filename: 'src/a.ts', patch: '11 +const x: any = 2' }],
        prTitle: 'boundary',
        prBody: '',
        remoteCommands: undefined,
        kodyRules: [
            {
                uuid: RULE_UUID,
                title: 'no any',
                rule: 'do not use any',
                status: 'active',
                severity: 'high',
                path: '**/*.ts',
            },
        ],
        ...over,
    };
}

type CapturedRunJudge = (args: {
    system: string;
    user: string;
    filename: string | null;
    ruleUuids: string[];
}) => Promise<any[]>;

// Drive the real execute() far enough to build the `runJudge` closure, capture
// it via the (mocked) judge, and hand it back WITHOUT running the real sweep —
// so runStructuredReviewCall is untouched until we invoke runJudge ourselves.
async function captureRunJudge(
    slotProvider?: string,
): Promise<CapturedRunJudge> {
    const provider = makeBoundaryProvider(slotProvider);
    let captured: CapturedRunJudge | undefined;
    mockJudge.mockImplementationOnce(async (args: any) => {
        captured = args.runJudge;
        return { violations: [], shardsRun: 1, shardsErrored: 0 };
    });
    await provider.execute(boundaryInput() as any);
    if (!captured) throw new Error('runJudge was not captured');
    return captured;
}

const invoke = (runJudge: CapturedRunJudge, over: any = {}) =>
    runJudge({
        system: 'SYS',
        user: 'USR',
        filename: 'src/a.ts',
        ruleUuids: [RULE_UUID],
        ...over,
    });

describe('KodyRulesAgentProvider — LLM.run request assembly (runJudge)', () => {
    beforeEach(() => {
        mockRunStructuredReviewCall.mockReset();
        mockJudge.mockClear();
    });

    it('sends the WIRE schema object (not the zod object) as `schema`', async () => {
        const runJudge = await captureRunJudge();
        mockRunStructuredReviewCall.mockResolvedValueOnce({ violations: [] });
        await invoke(runJudge);
        const call = mockRunStructuredReviewCall.mock.calls[0][0];
        // The provider must pass the wire schema, not re-derive a zod schema
        // (which would reintroduce the OpenAI-strict 400).
        expect(call.schema.jsonSchema).toEqual(
            (shardViolationsWireSchema as any).jsonSchema,
        );
    });

    it('logs an off-shape shard reply once, with the org, PR and file it came from', async () => {
        const provider = makeBoundaryProvider();
        const warn = jest.spyOn((provider as any).shardLogger, 'warn');
        let runJudge: CapturedRunJudge | undefined;
        mockJudge.mockImplementationOnce(async (args: any) => {
            runJudge = args.runJudge;
            return { violations: [], shardsRun: 1, shardsErrored: 0 };
        });
        await provider.execute(boundaryInput() as any);
        mockRunStructuredReviewCall.mockImplementationOnce(
            async (params: any) => {
                // What the executor does with a wrapped reply, then a re-ask.
                params.schema.validate({ answer: 'none' });
                return params.schema.validate({ result: { violations: [] } })
                    .value;
            },
        );
        warn.mockClear();

        await invoke(runJudge!);

        const entries = warn.mock.calls
            .map((c: any[]) => c[0])
            .filter((e: any) =>
                /off-shape kody-rules shard reply/.test(e.message),
            );
        expect(entries).toHaveLength(1);
        expect(entries[0].metadata).toMatchObject({
            organizationAndTeamData: {
                organizationId: 'org-xyz',
                teamId: 'team-1',
            },
            prNumber: 42,
            file: 'src/a.ts',
            reshapes: [
                { kind: 'rejected', keys: ['answer'] },
                { kind: 'recovered', reason: 'unwrapped-result' },
            ],
        });
    });

    it('threads system, user, runName, organizationId, and per-shard attrs verbatim', async () => {
        const runJudge = await captureRunJudge();
        mockRunStructuredReviewCall.mockResolvedValueOnce({ violations: [] });
        await invoke(runJudge, { system: 'THE-SYS', user: 'THE-USR' });
        const call = mockRunStructuredReviewCall.mock.calls[0][0];
        expect(call.system).toBe('THE-SYS');
        expect(call.user).toBe('THE-USR');
        expect(call.runName).toBe('kodus-rules-review-agent.shard');
        expect(call.organizationId).toBe('org-xyz');
        expect(call.attrs).toMatchObject({
            prNumber: 42,
            agentName: 'kodus-rules-review-agent',
            file: 'src/a.ts',
        });
    });

    it('omits the `file` attr for the PR-level shard (filename === null)', async () => {
        const runJudge = await captureRunJudge();
        mockRunStructuredReviewCall.mockResolvedValueOnce({ violations: [] });
        await invoke(runJudge, { filename: null });
        const call = mockRunStructuredReviewCall.mock.calls[0][0];
        expect(call.attrs).toMatchObject({
            prNumber: 42,
            agentName: 'kodus-rules-review-agent',
        });
        expect('file' in call.attrs).toBe(false);
    });

    it('passes NO byokConfig (undefined) when the org has no BYOK slot', async () => {
        const runJudge = await captureRunJudge(/* no slot */);
        mockRunStructuredReviewCall.mockResolvedValueOnce({ violations: [] });
        await invoke(runJudge);
        const call = mockRunStructuredReviewCall.mock.calls[0][0];
        expect(call.byokConfig).toBeUndefined();
    });

    it("declares the shard's prefixes for the prompt cache", async () => {
        const runJudge = await captureRunJudge('anthropic');
        mockRunStructuredReviewCall.mockResolvedValueOnce({ violations: [] });
        await invoke(runJudge, {
            user: 'RULES\nHEAD\nTAIL',
            cachePrefixes: ['RULES\n', 'RULES\nHEAD\n'],
        });
        const call = mockRunStructuredReviewCall.mock.calls[0][0];
        expect(call.promptCache).toEqual({
            userPrefixes: ['RULES\n', 'RULES\nHEAD\n'],
        });
    });

    it('declares nothing for a shard with nothing to mark', async () => {
        const runJudge = await captureRunJudge('anthropic');
        mockRunStructuredReviewCall.mockResolvedValueOnce({ violations: [] });
        await invoke(runJudge, { cachePrefixes: [] });
        const call = mockRunStructuredReviewCall.mock.calls[0][0];
        expect(call.promptCache).toBeUndefined();
    });

    it("tells the judge the model answered before it checks the findings' evidence", async () => {
        const provider = makeBoundaryProvider('anthropic');
        let runJudge: CapturedRunJudge | undefined;
        mockJudge.mockImplementationOnce(async (args: any) => {
            runJudge = args.runJudge;
            return { violations: [], shardsRun: 1, shardsErrored: 0 };
        });
        await provider.execute(boundaryInput() as any);
        const order: string[] = [];
        jest.spyOn((provider as any).shardLogger, 'log').mockImplementation(
            (entry: any) => {
                if (/withheld without verified evidence/.test(entry.message))
                    order.push('evidence');
            },
        );
        mockRunStructuredReviewCall.mockResolvedValueOnce({
            violations: [
                {
                    ruleId: 1,
                    needsRepositoryEvidence: true,
                    relevantLinesStart: 1,
                    relevantLinesEnd: 1,
                    suggestionContent: 'defined nowhere',
                },
            ],
        });
        await invoke(runJudge!, {
            ruleUnits: [{ uuid: RULE_UUID, rule: 'r' }],
            onAnswered: () => order.push('answered'),
        });
        expect(order).toEqual(['answered', 'evidence']);
    });

    it('does not tell the judge the model answered when the call failed: nothing was cached', async () => {
        const runJudge = await captureRunJudge('anthropic');
        const boom = new Error('boom');
        mockRunStructuredReviewCall.mockRejectedValueOnce(boom);
        const onAnswered = jest.fn();
        await expect(invoke(runJudge, { onAnswered })).rejects.toBe(boom);
        expect(onAnswered).not.toHaveBeenCalled();
    });

    it('logs how the shards were grouped for the prompt cache, with the org and PR', async () => {
        const provider = makeBoundaryProvider();
        const log = jest.spyOn((provider as any).shardLogger, 'log');
        const promptCacheStats = {
            fileShards: 5,
            groups: 2,
            sharedGroups: 1,
            siblings: 3,
            siblingsAfterLeader: 2,
            siblingsEarly: 1,
            idleWaits: 1,
            idleWaitMs: 800,
            leadersReleasedAtAnswer: 1,
            leaderHandovers: 0,
        };
        mockJudge.mockImplementationOnce(async () => ({
            violations: [],
            shardsRun: 5,
            shardsErrored: 0,
            promptCacheStats,
        }));
        await provider.execute(boundaryInput() as any);
        const entry = log.mock.calls
            .map((c: any[]) => c[0])
            .find((e: any) => /prompt cache/.test(e.message));
        expect(entry.message).toBe(
            "[kody-rules-shard] prompt cache: 5 file shard(s) in 2 head group(s), 1 shared; 2 of 3 sibling(s) read their leader, 1 sent early; 1 wait(s), 800 ms; 1 leader(s) released at the model's answer",
        );
        expect(entry.metadata).toMatchObject({
            organizationAndTeamData: {
                organizationId: 'org-xyz',
                teamId: 'team-1',
            },
            prNumber: 42,
            ...promptCacheStats,
        });
    });

    it('threads the resolved BYOK slot into the call unchanged', async () => {
        const runJudge = await captureRunJudge('openai');
        mockRunStructuredReviewCall.mockResolvedValueOnce({ violations: [] });
        await invoke(runJudge);
        const call = mockRunStructuredReviewCall.mock.calls[0][0];
        expect(call.byokConfig).toEqual(makeSlot('openai'));
    });
});

describe('KodyRulesAgentProvider — LLM.run envelope extraction (matrix A/B/C)', () => {
    beforeEach(() => {
        mockRunStructuredReviewCall.mockReset();
        mockJudge.mockClear();
    });

    const runWith = async (parsed: any) => {
        const runJudge = await captureRunJudge();
        mockRunStructuredReviewCall.mockResolvedValueOnce(parsed);
        return invoke(runJudge);
    };

    const oneViolation = { ruleId: 1, suggestionContent: 'avoid any' };

    it('row 1 — exact D {violations:[...]} recovers the array (happy path)', async () => {
        const out = await runWith({ violations: [oneViolation] });
        expect(out).toEqual([oneViolation]);
    });

    it('row 17 — null / undefined return → [] (safe default, no crash)', async () => {
        expect(await runWith(null)).toEqual([]);
        expect(await runWith(undefined)).toEqual([]);
    });

    it('row 30 — runJudge does NOT swallow an LLM.run throw (the per-shard catch owns fail-safe)', async () => {
        const runJudge = await captureRunJudge();
        mockRunStructuredReviewCall.mockRejectedValueOnce(
            new Error('network down'),
        );
        await expect(invoke(runJudge)).rejects.toThrow('network down');
    });
});

describe('KodyRulesAgentProvider — input variants + return shape (matrix D)', () => {
    beforeEach(() => {
        mockRunStructuredReviewCall.mockReset();
        mockJudge.mockClear();
    });

    // Real judge sweep + LLM mocked at runStructuredReviewCall.
    function makeExecProvider(runImpl?: (params: any) => Promise<any>) {
        mockRunStructuredReviewCall.mockImplementation(
            runImpl ?? (async () => ({ violations: [] })),
        );
        return makeBoundaryProvider(/* no BYOK */);
    }

    const execInput = (over: any = {}) => ({
        prNumber: 7,
        organizationAndTeamData: { organizationId: 'o', teamId: 't' },
        changedFiles: [{ filename: 'src/a.ts', patch: '11 +const x: any = 2' }],
        prTitle: 'p',
        prBody: '',
        remoteCommands: undefined,
        ...over,
    });

    const fileRule = {
        uuid: RULE_UUID,
        title: 'no any',
        rule: 'do not use any',
        status: 'active',
        severity: 'high',
        path: '**/*.ts',
    };
    const prRule = { ...fileRule, scope: KodyRulesScope.PULL_REQUEST };

    it('row 35 — file-scope rule but ZERO changed files → no shard, empty result, no LLM call', async () => {
        const provider = makeExecProvider();
        const out = await provider.execute(
            execInput({
                changedFiles: [],
                kodyRules: [{ ...fileRule, scope: KodyRulesScope.FILE }],
            }) as any,
        );
        expect(out.suggestions).toEqual([]);
        expect(mockRunStructuredReviewCall).not.toHaveBeenCalled();
    });

    it('row 38 — duplicate changed files → one shard per entry, no crash', async () => {
        const provider = makeExecProvider(async () => ({ violations: [] }));
        await provider.execute(
            execInput({
                changedFiles: [
                    { filename: 'dup.ts', patch: '11 +const x: any = 2' },
                    { filename: 'dup.ts', patch: '11 +const x: any = 2' },
                ],
                kodyRules: [fileRule],
            }) as any,
        );
        expect(mockRunStructuredReviewCall).toHaveBeenCalledTimes(2);
    });

    it('row 39 — changed file with undefined patch + rule with null fields → no crash, empty result', async () => {
        const provider = makeExecProvider(async () => ({ violations: [] }));
        const out = await provider.execute(
            execInput({
                changedFiles: [
                    {
                        filename: 'a.ts',
                        patch: undefined,
                        patchWithLinesStr: undefined,
                    },
                ],
                kodyRules: [
                    {
                        uuid: RULE_UUID,
                        title: null,
                        rule: null,
                        status: 'active',
                        path: '**/*.ts',
                    },
                ],
            }) as any,
        );
        expect(out.suggestions).toEqual([]);
        expect(mockRunStructuredReviewCall).toHaveBeenCalledTimes(1);
    });

    it('row 40 — whitespace-only + special-char diff is preserved in the shard prompt, no crash', async () => {
        const provider = makeExecProvider(async () => ({ violations: [] }));
        const weird = '10 +  \t 😀 <script>"quote"\\n';
        await provider.execute(
            execInput({
                changedFiles: [{ filename: 'a.ts', patch: weird }],
                kodyRules: [fileRule],
            }) as any,
        );
        const call = mockRunStructuredReviewCall.mock.calls[0][0];
        expect(call.user).toContain('😀');
        expect(call.user).toContain('<script>"quote"');
    });

    it('row 41 — PR diff budget boundary is off-by-one exact (== included, +1 omitted)', async () => {
        // Exactly at budget → included (no marker).
        let provider = makeExecProvider();
        await provider.execute(
            execInput({
                changedFiles: [
                    { filename: 'x.ts', patch: 'a'.repeat(150_000) },
                ],
                kodyRules: [prRule],
            }) as any,
        );
        expect(mockRunStructuredReviewCall.mock.calls[0][0].user).not.toContain(
            'diff omitted — PR diff budget exceeded',
        );

        // One char over → omitted (marker present).
        mockRunStructuredReviewCall.mockReset();
        provider = makeExecProvider();
        await provider.execute(
            execInput({
                changedFiles: [
                    { filename: 'x.ts', patch: 'a'.repeat(150_001) },
                ],
                kodyRules: [prRule],
            }) as any,
        );
        expect(mockRunStructuredReviewCall.mock.calls[0][0].user).toContain(
            'diff omitted — PR diff budget exceeded',
        );
    });

    it('row 42 — permuting changed-file order yields the same set of suggestions (metamorphic)', async () => {
        // The judge routes each file to its own shard; runJudge stamps attrs.file
        // with the filename, so the mock returns a finding only for a.ts.
        const runImpl = async (params: any) =>
            params.attrs?.file === 'a.ts'
                ? {
                      violations: [
                          {
                              ruleId: 1,
                              relevantLinesStart: 11,
                              relevantLinesEnd: 11,
                              existingCode: 'const x: any = 2',
                              suggestionContent: 'avoid any',
                              oneSentenceSummary: 'no any',
                          },
                      ],
                  }
                : { violations: [] };

        const filesAB = [
            { filename: 'a.ts', patch: '11 +const x: any = 2' },
            { filename: 'b.ts', patch: '11 +const y = 3' },
        ];
        const filesBA = [...filesAB].reverse();

        const out1 = await makeExecProvider(runImpl).execute(
            execInput({ changedFiles: filesAB, kodyRules: [fileRule] }) as any,
        );
        mockRunStructuredReviewCall.mockReset();
        const out2 = await makeExecProvider(runImpl).execute(
            execInput({ changedFiles: filesBA, kodyRules: [fileRule] }) as any,
        );

        const files1 = out1.suggestions.map((s: any) => s.relevantFile).sort();
        const files2 = out2.suggestions.map((s: any) => s.relevantFile).sort();
        expect(files1).toEqual(files2);
        expect(files1).toEqual(['a.ts']);
    });

    // ── B. semantic-but-wrong (the fields this boundary actually carries) ─────
    //
    // Rows 21 (boolean-as-string), 22 (boolean-as-yes/no) and 24 (enum out of
    // allowed set) are NOT applicable to this boundary: RawShardViolation (the D
    // it carries) has NO model-emitted boolean or enum field — the only decision
    // field is `ruleId` (a rule index) and the rest are free-text/line numbers;
    // severity is sourced from the RULE, not the model output. See rowsNA.
    // Row 26 (duplicate JSON keys) is a raw-JSON-parse concern resolved
    // last-wins DOWNSTREAM before `parsed` reaches L220 as a JS object — NA here.
    //
    // Row 23's dimension — "valid JSON, wrong VALUE ENCODING of a field" — DOES
    // apply: the one numeric decision field, `ruleId`, is routinely emitted as a
    // stringified number. resolveRuleId coerces "1" → index 1, so the violation
    // still resolves to its rule (recover, not drop).
    it('row 23 — ruleId emitted as a stringified number ("1") still resolves to its rule (encoding tolerance)', async () => {
        const provider = makeExecProvider(async () => ({
            violations: [
                {
                    ruleId: '1', // stringified index, not the number 1
                    relevantLinesStart: 11,
                    relevantLinesEnd: 11,
                    existingCode: 'const x: any = 2',
                    suggestionContent: 'avoid any',
                    oneSentenceSummary: 'no any',
                },
            ],
        }));
        const out = await provider.execute(
            execInput({ kodyRules: [fileRule] }) as any,
        );
        expect(out.suggestions).toHaveLength(1);
        expect((out.suggestions[0] as any).brokenKodyRulesIds).toEqual([
            RULE_UUID,
        ]);
    });

    it('row 23 (guard) — a non-scalar ruleId (boolean) is dropped, never mapped to a rule', async () => {
        const provider = makeExecProvider(async () => ({
            violations: [
                {
                    ruleId: true as any, // wrong-type encoding → resolveRuleId returns null
                    relevantLinesStart: 11,
                    suggestionContent: 'avoid any',
                    oneSentenceSummary: 'no any',
                },
            ],
        }));
        const out = await provider.execute(
            execInput({ kodyRules: [fileRule] }) as any,
        );
        expect(out.suggestions).toEqual([]);
    });

    it('row 25 — a ruleId index beyond the shard rule list is dropped (hallucinated index, not shipped)', async () => {
        const provider = makeExecProvider(async () => ({
            violations: [
                {
                    ruleId: 99, // only 1 rule in this shard
                    relevantLinesStart: 11,
                    suggestionContent: 'avoid any',
                    oneSentenceSummary: 'no any',
                },
            ],
        }));
        const out = await provider.execute(
            execInput({ kodyRules: [fileRule] }) as any,
        );
        expect(out.suggestions).toEqual([]);
    });

    // ── guaranteed return shape across layers ────────────────────────────────
});

// ── #1826: the claim checker sits between the judge and the mapper ───────────
// This path bypasses super.execute and with it the agentic finder's `verify`
// gate, so the claim check is the only thing between the model's word and a
// published comment. Derived from spec.md's P1 claim story:
//   KRC-04  a refuted claim never reaches mapAgentFindings
//   KRC-05  a verifiable claim with no lookup is discarded
//   KRC-06  every discard is logged with rule uuid, file and reason
//   KRC-09  a finding with no claim publishes exactly as before
// Plus the #1864 consequence: detector-derived findings now come out of the
// same judge, so they are claim-checked too.
describe('KodyRulesAgentProvider — claim check before publishing (#1826)', () => {
    beforeEach(() => {
        mockRunStructuredReviewCall.mockReset();
        mockJudge.mockClear();
    });

    const claimRule = {
        uuid: RULE_UUID,
        title: 'no unused imports',
        rule: 'Remove imports that are not used in the file.',
        status: 'active',
        severity: 'high',
        path: '**/*.ts',
    };

    const claimInput = (over: any = {}) => ({
        prNumber: 7,
        organizationAndTeamData: {
            organizationId: 'org-xyz',
            teamId: 'team-1',
        },
        changedFiles: [
            {
                filename: 'src/a.ts',
                patch: "3 +import { formatDate } from '../shared/date';",
                patchWithLinesStr:
                    "3 +import { formatDate } from '../shared/date';",
            },
        ],
        prTitle: 'p',
        prBody: '',
        remoteCommands: undefined,
        kodyRules: [claimRule],
        ...over,
    });

    const lookup = (over: any = {}): any => ({
        available: true,
        unavailableReason: '',
        grep: async () => 'No matches found.',
        read: async () => '',
        exists: async () => false,
        probe: async () => {},
        ...over,
    });

    const unusedFinding = {
        ruleId: 1,
        relevantLinesStart: 3,
        relevantLinesEnd: 3,
        existingCode: "import { formatDate } from '../shared/date';",
        suggestionContent: 'this import is unused',
        oneSentenceSummary: 'unused import',
        claimKind: 'unused',
        claimSymbol: 'formatDate',
    };

    it('never maps a finding whose claim the repository refutes', async () => {
        // The #1724 shape: the symbol IS used, twenty lines below the window.
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [unusedFinding],
        }));
        const provider = makeBoundaryProvider();
        const out = await provider.execute(
            claimInput({
                repoLookup: lookup({
                    grep: async () => 'src/a.ts:24:  return formatDate(x);',
                }),
            }) as any,
        );
        expect(out.suggestions).toEqual([]);
    });

    it('publishes the same finding when the repository confirms the claim', async () => {
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [unusedFinding],
        }));
        const provider = makeBoundaryProvider();
        const out = await provider.execute(
            claimInput({ repoLookup: lookup() }) as any,
        );
        expect(out.suggestions).toHaveLength(1);
        expect((out.suggestions[0] as any).brokenKodyRulesIds).toEqual([
            RULE_UUID,
        ]);
    });

    it('publishes a claim-free finding untouched, exactly as before', async () => {
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [
                {
                    ruleId: 1,
                    relevantLinesStart: 3,
                    relevantLinesEnd: 3,
                    existingCode: 'x',
                    suggestionContent: 'avoid this',
                    oneSentenceSummary: 's',
                },
            ],
        }));
        const provider = makeBoundaryProvider();
        const out = await provider.execute(
            claimInput({
                // even with no lookup at all — a finding that claims nothing is
                // not the checker's business
                repoLookup: undefined,
            }) as any,
        );
        expect(out.suggestions).toHaveLength(1);
    });

    it('discards a verifiable claim when the review has no repository lookup (KRC-05)', async () => {
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [unusedFinding],
        }));
        const provider = makeBoundaryProvider();
        const out = await provider.execute(
            claimInput({ repoLookup: undefined }) as any,
        );
        expect(out.suggestions).toEqual([]);
    });

    it('claim-checks a detector-derived finding too — one stream since #1864', async () => {
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [unusedFinding],
        }));
        const provider = makeBoundaryProvider();
        const out = await provider.execute(
            claimInput({
                kodyRules: [
                    {
                        ...claimRule,
                        detector: { type: 'regex', pattern: 'formatDate' },
                    },
                ],
                repoLookup: lookup({
                    grep: async () => 'src/a.ts:24:  return formatDate(x);',
                }),
            }) as any,
        );
        // the detector fired, the judge ran, and the claim check still dropped it
        expect(mockRunStructuredReviewCall).toHaveBeenCalledTimes(1);
        expect(out.suggestions).toEqual([]);
    });

    it('logs every discard with the org/team, the rule uuid, the file and a reason', async () => {
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [unusedFinding],
        }));
        const provider = makeBoundaryProvider();
        const warn = jest
            .spyOn((provider as any).shardLogger, 'warn')
            .mockImplementation(() => {});

        await provider.execute(
            claimInput({
                repoLookup: lookup({
                    grep: async () => 'src/a.ts:24:  return formatDate(x);',
                }),
            }) as any,
        );

        const discard = warn.mock.calls
            .map((c) => c[0] as any)
            .find((e) => e?.metadata?.ruleUuid === RULE_UUID);
        expect(discard).toBeDefined();
        expect(discard.metadata.organizationAndTeamData).toEqual({
            organizationId: 'org-xyz',
            teamId: 'team-1',
        });
        expect(discard.metadata.filename).toBe('src/a.ts');
        expect(discard.metadata.claimKind).toBe('unused');
        expect(discard.metadata.reason).toContain('formatDate');
        expect(discard.message).toContain('discarded a finding');
    });

    it('drops only the refuted finding and keeps the rest of the shard', async () => {
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [
                unusedFinding,
                {
                    ruleId: 1,
                    relevantLinesStart: 4,
                    relevantLinesEnd: 4,
                    existingCode: 'y',
                    suggestionContent: 'unrelated finding',
                    oneSentenceSummary: 's',
                },
            ],
        }));
        const provider = makeBoundaryProvider();
        const out = await provider.execute(
            claimInput({
                repoLookup: lookup({
                    grep: async () => 'src/a.ts:24:  return formatDate(x);',
                }),
            }) as any,
        );
        expect(out.suggestions).toHaveLength(1);
        expect(out.suggestions[0].relevantLinesStart).toBe(4);
    });
});

// ── #1826: a rule we cannot judge is skipped, and said so ───────────────────
// Derived from spec.md's P2 story:
//   KRC-15  an unsatisfied context need means the rule is NOT judged
//   KRC-16  skipped rules are reported with their count and titles
//   KRC-31  an all-skipped review reports as degraded, never as a clean pass
describe('KodyRulesAgentProvider — skipping a rule whose context is unavailable (#1826)', () => {
    beforeEach(() => {
        mockRunStructuredReviewCall.mockReset();
        mockJudge.mockClear();
    });

    const needyRule = (over: any = {}) => ({
        uuid: RULE_UUID,
        title: 'endpoints keep their symbol usage consistent',
        rule: 'Check every other use of a symbol this change touches.',
        status: 'active',
        severity: 'high',
        path: '**/*.ts',
        contextNeed: {
            need: 'symbol-references',
            sourceHash: 'h',
            source: 'compiler',
            inferredAt: new Date(0),
        },
        ...over,
    });

    const needyInput = (over: any = {}) => ({
        prNumber: 9,
        organizationAndTeamData: {
            organizationId: 'org-xyz',
            teamId: 'team-1',
        },
        changedFiles: [
            {
                filename: 'src/a.ts',
                patch: '@@ -1,1 +3,2 @@\n+export function renderInvoice(order) {}',
                patchWithLinesStr: '3 +export function renderInvoice(order) {}',
            },
        ],
        prTitle: 'p',
        prBody: '',
        remoteCommands: undefined,
        kodyRules: [needyRule()],
        ...over,
    });

    const workingLookup = (over: any = {}): any => ({
        available: true,
        unavailableReason: '',
        grep: async () => 'src/b.ts:9: renderInvoice(order)',
        read: async () => 'export function renderInvoice(order) {}',
        exists: async () => true,
        probe: async () => {},
        ...over,
    });

    it('does not shard a rule whose declared context could not be retrieved (KRC-15)', async () => {
        const provider = makeBoundaryProvider();
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [],
        }));

        // No lookup at all -> the symbol grep throws -> the need is unmet. The
        // rule is the only one in the review, so nothing is left to judge.
        await expect(
            provider.execute(
                needyInput({
                    // a second, diff-only rule keeps this out of the
                    // all-skipped escalation so we can observe the skip alone
                    kodyRules: [
                        needyRule(),
                        {
                            uuid: 'rule-diff-only',
                            title: 'no any',
                            rule: 'do not use any',
                            status: 'active',
                            severity: 'high',
                            path: '**/*.ts',
                        },
                    ],
                    repoLookup: undefined,
                }) as any,
            ),
        ).resolves.toBeDefined();

        const shardedRuleUuids = mockRunStructuredReviewCall.mock.calls
            .map((call) => call[0]?.user as string)
            .join('\n');
        expect(shardedRuleUuids).toContain('no any');
        expect(shardedRuleUuids).not.toContain(
            'endpoints keep their symbol usage consistent',
        );
    });

    it('judges the rule normally when the context IS retrieved', async () => {
        const provider = makeBoundaryProvider();
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [],
        }));

        await provider.execute(
            needyInput({ repoLookup: workingLookup() }) as any,
        );

        const user = mockRunStructuredReviewCall.mock.calls
            .map((call) => call[0]?.user as string)
            .join('\n');
        expect(user).toContain('endpoints keep their symbol usage consistent');
        expect(user).toContain('<Context>');
        expect(user).toContain('src/b.ts:9: renderInvoice(order)');
    });

    it('reports the skipped rules as a review warning naming them (KRC-16)', async () => {
        const provider = makeBoundaryProvider();
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [],
        }));

        const out = await provider.execute(
            needyInput({
                kodyRules: [
                    needyRule(),
                    {
                        uuid: 'rule-diff-only',
                        title: 'no any',
                        rule: 'do not use any',
                        status: 'active',
                        severity: 'high',
                        path: '**/*.ts',
                    },
                ],
                repoLookup: undefined,
            }) as any,
        );

        expect(out.warnings).toHaveLength(1);
        expect(out.warnings![0].kind).toBe('RULE_CONTEXT_UNAVAILABLE');
        expect(out.warnings![0].reason).toBe('sandbox_unavailable');
        expect(out.warnings![0].contextWindowTokens).toBe(0);
        expect(out.warnings![0].detail).toContain('1 Kody Rule(s)');
        expect(out.warnings![0].detail).toContain(
            'endpoints keep their symbol usage consistent',
        );
    });

    const withDiffOnlyNeighbour = (over: any = {}) =>
        needyInput({
            kodyRules: [
                needyRule(),
                {
                    uuid: 'rule-diff-only',
                    title: 'no any',
                    rule: 'do not use any',
                    status: 'active',
                    severity: 'high',
                    path: '**/*.ts',
                },
            ],
            ...over,
        });

    it('says the rule was skipped because the Git host refused the credentials (#2947)', async () => {
        const provider = makeBoundaryProvider();
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [],
        }));

        const out = await provider.execute(
            withDiffOnlyNeighbour({
                repoLookup: buildRepoLookup(undefined, undefined, {
                    cause: 'repository_access',
                }),
            }) as any,
        );

        expect(out.warnings).toHaveLength(1);
        expect(out.warnings![0]).toMatchObject({
            kind: 'RULE_CONTEXT_UNAVAILABLE',
            reason: 'repository_access',
            ruleTitles: ['endpoints keep their symbol usage consistent'],
        });
    });

    it("names the cause in Kodus's words, never the lookup's own reason text (#2947)", async () => {
        const provider = makeBoundaryProvider();
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [],
        }));
        const leaky = {
            ...workingLookup(),
            available: false,
            unavailableReason:
                "fatal: could not read Username for 'https://jdoe-bot@git.example/acme-corp/billing.git'",
            unavailableCause: 'repository_access',
            grep: async () => {
                throw new Error('unavailable');
            },
        };

        const thrown = await provider
            .execute(needyInput({ repoLookup: leaky }) as any)
            .then(
                () => null,
                (err) => err,
            );
        expect(thrown).toBeInstanceOf(AgentDegradedError);
        const shown = [
            thrown.message,
            ...thrown.warnings.map((w: any) => w.detail),
        ].join('\n');
        expect(shown).toContain("refused Kodus's credentials");
        for (const leaked of ['git.example', 'acme-corp', 'jdoe', 'fatal:']) {
            expect(shown).not.toContain(leaked);
        }
    });

    it('says the rule was skipped because reading the repository failed, when the search answered with an error (#2947)', async () => {
        const provider = makeBoundaryProvider();
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [],
        }));

        const out = await provider.execute(
            withDiffOnlyNeighbour({
                repoLookup: workingLookup({
                    grep: async () => 'Error: rg: regex parse error',
                }),
            }) as any,
        );

        expect(out.warnings).toHaveLength(1);
        expect(out.warnings![0].reason).toBe('lookup_failed');
    });

    it('judges the rule when the hunk only passes callbacks, with nothing to search (#2947)', async () => {
        const provider = makeBoundaryProvider();
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [],
        }));
        const lookup = workingLookup();
        const grep = jest.spyOn(lookup, 'grep');

        const out = await provider.execute(
            needyInput({
                changedFiles: [
                    {
                        filename: 'src/invoice-list.tsx',
                        patch: [
                            '@@ -10,2 +10,4 @@',
                            '   const rows = useRows();',
                            '+  const ids = rows.map((row) => row.id);',
                            '+  useEffect(() => refresh(ids), [ids]);',
                        ].join('\n'),
                    },
                ],
                kodyRules: [needyRule({ path: '**/*.tsx' })],
                repoLookup: lookup,
            }) as any,
        );

        expect(grep).not.toHaveBeenCalled();
        expect(
            mockRunStructuredReviewCall.mock.calls
                .map((call) => call[0]?.user as string)
                .join('\n'),
        ).toContain('endpoints keep their symbol usage consistent');
        // Judged, so nothing on the PR; the app records that it was judged
        // on the diff alone, so a miss can be explained.
        expect(out.warnings).toEqual([
            expect.objectContaining({
                kind: 'RULE_JUDGED_ON_DIFF',
                reason: 'no_symbol_to_search',
                ruleTitles: ['endpoints keep their symbol usage consistent'],
            }),
        ]);
    });

    it('logs which names each file searched and how many files named more than it could search', async () => {
        const provider = makeBoundaryProvider();
        const log = jest.spyOn((provider as any).shardLogger, 'log');
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [],
        }));

        await provider.execute(
            needyInput({
                changedFiles: [
                    {
                        filename: 'src/a.ts',
                        patch: '@@ -1,1 +3,2 @@\n+export function renderInvoice(order) {}',
                    },
                    {
                        filename: 'src/b.ts',
                        patch: [
                            '@@ -1,1 +1,4 @@',
                            '+export function chargeCustomer(order) {}',
                            '+export function refundCustomer(order) {}',
                            '+export function voidInvoice(order) {}',
                            '+export function closeInvoice(order) {}',
                        ].join('\n'),
                    },
                ],
                repoLookup: workingLookup(),
            }) as any,
        );

        const done = log.mock.calls
            .map((c: any[]) => c[0])
            .find((e: any) => /\(sharded\) done/.test(e.message));
        expect(done.metadata).toMatchObject({
            symbolsSearched: {
                'src/a.ts': ['renderInvoice'],
                'src/b.ts': ['chargeCustomer', 'refundCustomer', 'voidInvoice'],
            },
            symbolReferencesOverCap: 1,
        });
    });

    it('reports a rule not evaluated on some files though judged on others, with the file count (#2947)', async () => {
        const provider = makeBoundaryProvider();
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [],
        }));
        const lookup = workingLookup({
            grep: async (pattern: string) =>
                pattern.includes('renderInvoice')
                    ? 'src/c.ts:9: renderInvoice(order)'
                    : 'Error: rg: regex parse error',
        });

        const out = await provider.execute(
            needyInput({
                changedFiles: [
                    {
                        filename: 'src/a.ts',
                        patch: '@@ -1,1 +3,2 @@\n+export function renderInvoice(order) {}',
                    },
                    {
                        filename: 'src/b.ts',
                        patch: '@@ -1,1 +3,2 @@\n+export function chargeCustomer(order) {}',
                    },
                ],
                repoLookup: lookup,
            }) as any,
        );

        expect(out.warnings).toEqual([
            expect.objectContaining({
                kind: 'RULE_CONTEXT_UNAVAILABLE',
                reason: 'lookup_failed',
                ruleTitles: ['endpoints keep their symbol usage consistent'],
                ruleSkippedFiles: {
                    'endpoints keep their symbol usage consistent': {
                        skipped: 1,
                        of: 2,
                        files: ['src/b.ts'],
                    },
                },
            }),
        ]);
        expect(mockRunStructuredReviewCall).toHaveBeenCalled();
    });

    it('gives no file count to a title two skipped rules share, since one count cannot speak for both (#2947)', async () => {
        const provider = makeBoundaryProvider();
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [],
        }));
        const lookup = workingLookup({
            grep: async (pattern: string) =>
                pattern.includes('renderInvoice')
                    ? 'src/c.ts:9: renderInvoice(order)'
                    : 'Error: rg: regex parse error',
        });

        const out = await provider.execute(
            needyInput({
                changedFiles: [
                    {
                        filename: 'src/a.ts',
                        patch: '@@ -1,1 +3,2 @@\n+export function renderInvoice(order) {}',
                    },
                    {
                        filename: 'src/b.ts',
                        patch: '@@ -1,1 +3,2 @@\n+export function chargeCustomer(order) {}',
                    },
                ],
                // Same title: one judged on a.ts and skipped on b.ts, the other
                // covering only b.ts and so skipped everywhere.
                kodyRules: [
                    needyRule(),
                    needyRule({ uuid: 'rule-b', path: 'src/b.ts' }),
                ],
                repoLookup: lookup,
            }) as any,
        );

        expect(out.warnings).toHaveLength(1);
        expect(out.warnings![0].ruleSkippedFiles).toBeUndefined();
        expect(out.warnings![0].detail).not.toMatch(/of \d+ files/);
    });

    const scopedTo = (extensions: string[]) => ({
        extensions,
        sourceHash: 'h',
        source: 'compiler',
        inferredAt: new Date(0),
    });

    it("counts only the files the rule's language scope covers, and searches nothing for the others (#2947)", async () => {
        const provider = makeBoundaryProvider();
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [],
        }));
        const lookup = workingLookup({
            grep: async (pattern: string) =>
                pattern.includes('renderInvoice')
                    ? 'src/c.ts:9: renderInvoice(order)'
                    : 'Error: rg: regex parse error',
        });
        const grep = jest.spyOn(lookup, 'grep');

        const out = await provider.execute(
            needyInput({
                changedFiles: [
                    {
                        filename: 'src/a.ts',
                        patch: '@@ -1,1 +3,2 @@\n+export function renderInvoice(order) {}',
                    },
                    {
                        filename: 'src/b.ts',
                        patch: '@@ -1,1 +3,2 @@\n+export function chargeCustomer(order) {}',
                    },
                    {
                        filename: 'scripts/settle.py',
                        patch: '@@ -1,1 +3,2 @@\n+def settle_invoice(order):',
                    },
                ],
                kodyRules: [
                    needyRule({ path: '**/*', fileScope: scopedTo(['.ts']) }),
                ],
                repoLookup: lookup,
            }) as any,
        );

        expect(grep.mock.calls.map(([pattern]) => pattern)).not.toContain(
            'settle_invoice',
        );
        expect(out.warnings).toEqual([
            expect.objectContaining({
                kind: 'RULE_CONTEXT_UNAVAILABLE',
                ruleSkippedFiles: {
                    'endpoints keep their symbol usage consistent': {
                        skipped: 1,
                        of: 2,
                        files: ['src/b.ts'],
                    },
                },
            }),
        ]);
    });

    it('never records a rule as judged on the diff for files its language scope leaves out (#2947)', async () => {
        const provider = makeBoundaryProvider();
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [],
        }));

        const out = await provider.execute(
            needyInput({
                changedFiles: [
                    {
                        filename: 'src/invoice-list.tsx',
                        patch: [
                            '@@ -10,2 +10,3 @@',
                            '   const rows = useRows();',
                            '+  const ids = rows.map((row) => row.id);',
                        ].join('\n'),
                    },
                ],
                kodyRules: [
                    needyRule({ path: '**/*', fileScope: scopedTo(['.py']) }),
                ],
                repoLookup: workingLookup(),
            }) as any,
        );

        expect(out.warnings).toBeUndefined();
    });

    it("leaves out files where the rule's detector found nothing, so they are neither searched nor counted (#2947)", async () => {
        const provider = makeBoundaryProvider();
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [],
        }));
        const lookup = workingLookup({
            grep: async (pattern: string) =>
                pattern.includes('renderInvoice')
                    ? 'src/c.ts:9: renderInvoice(order)'
                    : 'Error: rg: regex parse error',
        });
        const grep = jest.spyOn(lookup, 'grep');

        const out = await provider.execute(
            needyInput({
                changedFiles: [
                    {
                        filename: 'src/a.ts',
                        patch: '@@ -1,1 +3,2 @@\n+export function renderInvoice(order) { console.log(order); }',
                        patchWithLinesStr:
                            '3 +export function renderInvoice(order) { console.log(order); }',
                    },
                    {
                        filename: 'src/b.ts',
                        patch: '@@ -1,1 +3,2 @@\n+export function chargeCustomer(order) {}',
                        patchWithLinesStr:
                            '3 +export function chargeCustomer(order) {}',
                    },
                ],
                kodyRules: [
                    needyRule({
                        detector: { type: 'regex', pattern: 'console\\.log' },
                    }),
                ],
                repoLookup: lookup,
            }) as any,
        );

        const searched = grep.mock.calls.map(([pattern]) => pattern);
        expect(searched).toContain('renderInvoice');
        expect(searched).not.toContain('chargeCustomer');
        expect(out.warnings).toBeUndefined();
    });

    it('emits no warning when every rule was judged', async () => {
        const provider = makeBoundaryProvider();
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [],
        }));

        const out = await provider.execute(
            needyInput({ repoLookup: workingLookup() }) as any,
        );

        expect(out.warnings).toBeUndefined();
    });

    it('fails the review rather than reporting a clean pass when EVERY rule was skipped (KRC-31)', async () => {
        const provider = makeBoundaryProvider();
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [],
        }));

        await expect(
            provider.execute(needyInput({ repoLookup: undefined }) as any),
        ).rejects.toThrow(
            /all 1 rule\(s\) need repository context this review could not retrieve/,
        );
        // and it names what was skipped, so the PR check text is actionable
        await expect(
            provider.execute(needyInput({ repoLookup: undefined }) as any),
        ).rejects.toThrow(/endpoints keep their symbol usage consistent/);

        // The message alone never reaches the PR: it renders only for a FAILED
        // review, and kody-rules is not a critical agent, so this one is
        // partial. The names travel on the error, which the orchestrator
        // harvests on rejection — so the PRODUCER half needs its own guard.
        // Without it, throwing with an empty warning list left the whole gate
        // green (Verifier round 3, gap 1).
        const thrown = await provider
            .execute(needyInput({ repoLookup: undefined }) as any)
            .then(
                () => null,
                (err) => err,
            );
        expect(thrown).toBeInstanceOf(AgentDegradedError);
        expect(thrown.warnings).toHaveLength(1);
        expect(thrown.warnings[0]).toMatchObject({
            kind: 'RULE_CONTEXT_UNAVAILABLE',
            reason: 'sandbox_unavailable',
        });
        expect(thrown.message).toContain(
            'no copy of the repository could be prepared',
        );
        expect(thrown.warnings[0].detail).toContain(
            'endpoints keep their symbol usage consistent',
        );

        // nothing was judged, so no shard call was ever made
        expect(mockRunStructuredReviewCall).not.toHaveBeenCalled();
    });

    it('leaves a review of diff-only rules completely unchanged', async () => {
        const provider = makeBoundaryProvider();
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [],
        }));
        const lookup = workingLookup();
        const grep = jest.spyOn(lookup, 'grep');

        const out = await provider.execute(
            needyInput({
                kodyRules: [
                    {
                        uuid: RULE_UUID,
                        title: 'no any',
                        rule: 'do not use any',
                        status: 'active',
                        severity: 'high',
                        path: '**/*.ts',
                    },
                ],
                repoLookup: lookup,
            }) as any,
        );

        expect(out.warnings).toBeUndefined();
        expect(grep).not.toHaveBeenCalled();
        expect(mockRunStructuredReviewCall).toHaveBeenCalledTimes(1);
        expect(mockRunStructuredReviewCall.mock.calls[0][0].user).not.toContain(
            '<Context>',
        );
    });
});

// ── #1826 KRC-22: the empty-read protection has to fire IN a review ─────────
// `probe()` existed and was unit-tested but had no production call site, so a
// lookup answering with silence stayed "available" for the whole review and
// every claim check read that silence as evidence. These tests drive the real
// `buildRepoLookup` through `provider.execute`, which is the only place the
// protection can be observed end to end.
describe('KodyRulesAgentProvider — probing the lookup before trusting it (#1826, KRC-22)', () => {
    beforeEach(() => {
        mockRunStructuredReviewCall.mockReset();
        mockJudge.mockClear();
    });

    const RULE = {
        uuid: RULE_UUID,
        title: 'no unused imports',
        rule: 'Remove imports that are not used in the file.',
        status: 'active',
        severity: 'high',
        path: '**/*.ts',
    };

    const unusedFinding = {
        ruleId: 1,
        relevantLinesStart: 3,
        relevantLinesEnd: 3,
        existingCode: "import { formatDate } from '../shared/date';",
        suggestionContent: 'this import is unused',
        oneSentenceSummary: 'unused import',
        claimKind: 'unused',
        claimSymbol: 'formatDate',
    };

    /** A sandbox handle the real buildRepoLookup reports as available. */
    const handle = (remote: any = {}): any => ({
        type: 'e2b',
        remoteCommands: {
            grep: async () => 'No matches found.',
            read: async () => 'export const a = 1;\n',
            listDir: async () => '',
            ...remote,
        },
    });

    const input = (over: any = {}) => ({
        prNumber: 7,
        organizationAndTeamData: {
            organizationId: 'org-xyz',
            teamId: 'team-1',
        },
        changedFiles: [
            {
                filename: 'src/a.ts',
                status: 'modified',
                patch: "3 +import { formatDate } from '../shared/date';",
                patchWithLinesStr:
                    "3 +import { formatDate } from '../shared/date';",
            },
        ],
        prTitle: 'p',
        prBody: '',
        remoteCommands: undefined,
        kodyRules: [RULE],
        ...over,
    });

    it('drops a claim the lookup only "confirmed" with silence, and records the flip', async () => {
        // The lookup says it is available, but every read comes back empty:
        // NULL_SANDBOX_INSTANCE's exact signature. Its grep answers "No
        // matches found.", which would CONFIRM the unused claim and publish
        // the finding — the silence-as-evidence bug KRC-22 exists to stop.
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [unusedFinding],
        }));
        const warn = jest.fn();
        const lookup = buildRepoLookup(handle({ read: async () => '' }), {
            warn,
        } as any);
        const provider = makeBoundaryProvider();

        const out = await provider.execute(
            input({ repoLookup: lookup }) as any,
        );

        expect(lookup.available).toBe(false);
        expect(out.suggestions).toEqual([]);
        const flip = warn.mock.calls
            .map((c) => c[0] as any)
            .find((e) => e?.message?.includes('[repo-lookup] disabled'));
        expect(flip).toBeDefined();
        expect(flip.metadata.file).toBe('src/a.ts');
    });

    it('publishes that same finding when the probe reads real content', async () => {
        // Same review, same "No matches found." grep — the ONLY difference is
        // that the lookup can actually read the repository.
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [unusedFinding],
        }));
        const lookup = buildRepoLookup(handle());
        const provider = makeBoundaryProvider();

        const out = await provider.execute(
            input({ repoLookup: lookup }) as any,
        );

        expect(lookup.available).toBe(true);
        expect(out.suggestions).toHaveLength(1);
    });

    it('probes the largest surviving patch, never a removed file', async () => {
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [],
        }));
        const read = jest.fn(
            async (_path: string, _start: number, _end: number) => 'content',
        );
        const lookup = buildRepoLookup(handle({ read }));
        const provider = makeBoundaryProvider();

        await provider.execute(
            input({
                repoLookup: lookup,
                changedFiles: [
                    {
                        filename: 'gone.ts',
                        status: 'removed',
                        patch: 'x'.repeat(500),
                    },
                    { filename: 'tiny.ts', status: 'modified', patch: 'y' },
                    {
                        filename: 'big.ts',
                        status: 'modified',
                        patch: 'z'.repeat(200),
                    },
                ],
            }) as any,
        );

        expect(read).toHaveBeenCalled();
        expect(read.mock.calls[0][0]).toBe('big.ts');
    });

    it('does not probe when the PR carries no readable changed file', async () => {
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [],
        }));
        const read = jest.fn(async () => '');
        const lookup = buildRepoLookup(handle({ read }));
        const provider = makeBoundaryProvider();

        await provider.execute(
            input({
                repoLookup: lookup,
                changedFiles: [
                    { filename: 'gone.ts', status: 'removed', patch: 'x' },
                ],
            }) as any,
        );

        expect(read).not.toHaveBeenCalled();
        expect(lookup.available).toBe(true);
    });

    it('shares one lookup instance: a flip reaches the retrieval AND the claim check', async () => {
        // A needy rule plus a claim-carrying finding in the SAME review. The
        // provider used to build two independent RepoLookups, so a flip caught
        // by one could not reach the other.
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [unusedFinding],
        }));
        const lookup = buildRepoLookup(handle({ read: async () => '' }));
        const provider = makeBoundaryProvider();

        const out = await provider.execute(
            input({
                repoLookup: lookup,
                // The hunk must define a symbol: one that defines none asks
                // the repository nothing, so the flip would never be reached.
                changedFiles: [
                    {
                        filename: 'src/a.ts',
                        status: 'modified',
                        patch: [
                            '@@ -1,2 +1,4 @@',
                            ' line one',
                            ' line two',
                            "+import { formatDate } from '../shared/date';",
                            '+export function renderInvoice(order) {}',
                        ].join('\n'),
                        patchWithLinesStr: [
                            "3 +import { formatDate } from '../shared/date';",
                            '4 +export function renderInvoice(order) {}',
                        ].join('\n'),
                    },
                ],
                kodyRules: [
                    RULE,
                    {
                        uuid: 'rule-needy',
                        title: 'symbol usage stays consistent',
                        rule: 'Check every other use of a symbol this change touches.',
                        status: 'active',
                        severity: 'high',
                        path: '**/*.ts',
                        contextNeed: {
                            need: 'symbol-references',
                            sourceHash: 'h',
                            source: 'compiler',
                            inferredAt: new Date(0),
                        },
                    },
                ],
            }) as any,
        );

        // retrieval side: the needy rule was never sharded
        const sharded = mockRunStructuredReviewCall.mock.calls
            .map((call) => call[0]?.user as string)
            .join('\n');
        expect(sharded).not.toContain('symbol usage stays consistent');
        // and it is reported
        expect(
            out.warnings?.some(
                (w: any) => w.kind === 'RULE_CONTEXT_UNAVAILABLE',
            ),
        ).toBe(true);
        // claim-check side: the same flipped instance dropped the finding
        expect(out.suggestions).toEqual([]);
    });
});

// Azure Repos names changed files with a leading "/" ("/src/util.ts") and the
// sandbox rejects absolute paths. A companion-file rule on such a PR has to be
// judged with the repository's answer, not skipped as context unavailable.
describe('KodyRulesAgentProvider — a PR whose changed files start with "/" (Azure Repos)', () => {
    let dir: string;

    beforeEach(() => {
        mockRunStructuredReviewCall.mockReset();
        mockRunStructuredReviewCall.mockImplementation(async () => ({
            violations: [],
        }));
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kody-azure-paths-'));
        const write = (rel: string, content: string) => {
            fs.mkdirSync(path.dirname(path.join(dir, rel)), {
                recursive: true,
            });
            fs.writeFileSync(path.join(dir, rel), content);
        };
        write(
            'src/main.ts',
            'export const total = (n: number[]) => n.length;\n',
        );
        write('src/util.ts', 'export const slugify = (t: string) => t;\n');
        write('src/main.spec.ts', "import { total } from './main';\n");
    });

    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('judges a companion-file rule with what the repository holds', async () => {
        const lookup = buildRepoLookup({
            type: 'local',
            sandboxId: dir,
            repoDir: dir,
            remoteCommands: (
                new LocalSandboxService({} as any) as any
            ).buildRemoteCommands(dir),
        } as any);
        const provider = makeBoundaryProvider();

        const out = await provider.execute({
            prNumber: 9,
            organizationAndTeamData: {
                organizationId: 'org-xyz',
                teamId: 'team-1',
            },
            changedFiles: [
                {
                    filename: '/src/util.ts',
                    status: 'modified',
                    patch: '@@ -1 +1 @@\n-export const slugify = (t: string) => t.trim();\n+export const slugify = (t: string) => t;',
                },
                {
                    filename: '/src/main.ts',
                    status: 'modified',
                    patch: '@@ -1 +1 @@\n-export const total = (n: number[]) => 0;\n+export const total = (n: number[]) => n.length;',
                },
            ],
            prTitle: 'p',
            prBody: '',
            remoteCommands: undefined,
            repoLookup: lookup,
            kodyRules: [
                {
                    uuid: RULE_UUID,
                    title: 'modules have a companion spec',
                    rule: 'Every changed module must have a companion spec file.',
                    status: 'active',
                    severity: 'high',
                    scope: 'file',
                    path: '**/*.ts',
                    contextNeed: {
                        need: 'sibling-file',
                        sourceHash: 'h',
                        source: 'compiler',
                        inferredAt: new Date(0),
                    },
                },
            ],
        } as any);

        expect(lookup.available).toBe(true);
        expect(
            out.warnings?.some(
                (w: any) => w.kind === 'RULE_CONTEXT_UNAVAILABLE',
            ),
        ).toBeFalsy();
        const prompts = mockRunStructuredReviewCall.mock.calls
            .map((call) => call[0]?.user as string)
            .join('\n');
        expect(prompts).toContain('- /src/main.spec.ts: exists');
        expect(prompts).toContain('- /src/util.spec.ts: does not exist');
    });
});

describe('KodyRulesAgentProvider — rule activity', () => {
    const judged = (evaluatedRuleUuids: string[], firedRuleUuids: string[]) =>
        mockJudge.mockImplementationOnce(async () => ({
            violations: [],
            shardsRun: 1,
            shardsErrored: 0,
            evaluatedRuleUuids,
            firedRuleUuids,
        }));

    const providerWith = (recorder?: { recordRuleActivity: jest.Mock }) =>
        new KodyRulesAgentProvider(
            { resolveTaskSlot: jest.fn(async () => makeSlot('openai')) } as any,
            {} as any,
            undefined,
            undefined,
            undefined,
            recorder as any,
        );

    beforeEach(() => {
        mockRunStructuredReviewCall.mockReset();
        mockJudge.mockClear();
    });

    it('records the rules the judge evaluated and the ones that fired', async () => {
        const recorder = {
            recordRuleActivity: jest.fn().mockResolvedValue(undefined),
        };
        judged([RULE_UUID], [RULE_UUID]);

        await providerWith(recorder).execute(boundaryInput() as any);

        expect(recorder.recordRuleActivity).toHaveBeenCalledWith(
            'org-xyz',
            { evaluated: [RULE_UUID], fired: [RULE_UUID] },
            expect.any(Date),
        );
    });

    it('records nothing when no rule reached the model', async () => {
        const recorder = {
            recordRuleActivity: jest.fn().mockResolvedValue(undefined),
        };
        judged([], []);

        await providerWith(recorder).execute(boundaryInput() as any);

        expect(recorder.recordRuleActivity).not.toHaveBeenCalled();
    });

    it('finishes the review when recording fails', async () => {
        const recorder = {
            recordRuleActivity: jest
                .fn()
                .mockRejectedValue(new Error('mongo down')),
        };
        judged([RULE_UUID], []);

        await expect(
            providerWith(recorder).execute(boundaryInput() as any),
        ).resolves.toEqual(expect.objectContaining({ suggestions: [] }));
        expect(recorder.recordRuleActivity).toHaveBeenCalledTimes(1);
        // Let the rejection reach its handler: an unhandled one fails the run.
        await new Promise((resolve) => setImmediate(resolve));
    });

    // The model flags the rule once; the evidence check decides whether the
    // finding is kept. The judge only counts what was kept.
    const judgedWithOneFinding = () => {
        mockRunStructuredReviewCall.mockResolvedValueOnce({
            violations: [
                {
                    ruleId: 1,
                    needsRepositoryEvidence: true,
                    relevantLinesStart: 1,
                    relevantLinesEnd: 1,
                    suggestionContent: 'defined nowhere',
                },
            ],
        });
        mockJudge.mockImplementationOnce(async (args: any) => {
            const kept = await args.runJudge({
                system: 'SYS',
                user: 'USR',
                filename: 'src/a.ts',
                ruleUuids: [RULE_UUID],
                ruleUnits: [{ uuid: RULE_UUID, rule: 'r' }],
            });
            return {
                violations: [],
                shardsRun: 1,
                shardsErrored: 0,
                evaluatedRuleUuids: [RULE_UUID],
                firedRuleUuids: kept.length ? [RULE_UUID] : [],
            };
        });
    };

    const recordedFired = async () => {
        const recorder = {
            recordRuleActivity: jest.fn().mockResolvedValue(undefined),
        };
        await providerWith(recorder).execute(boundaryInput() as any);
        expect(recorder.recordRuleActivity).toHaveBeenCalledTimes(1);
        return recorder.recordRuleActivity.mock.calls[0][1].fired;
    };

    it('counts a finding withheld because no sandbox could check it as fired', async () => {
        judgedWithOneFinding();

        expect(await recordedFired()).toEqual([RULE_UUID]);
    });

    it('counts a finding withheld because its evidence check failed as fired', async () => {
        mockEvidenceVerifier.mockImplementationOnce(() => async () => {
            throw new Error('sandbox lost');
        });
        judgedWithOneFinding();

        expect(await recordedFired()).toEqual([RULE_UUID]);
    });

    it('does not count a finding the evidence refuted', async () => {
        mockEvidenceVerifier.mockImplementationOnce(
            () => async () => 'refuted',
        );
        judgedWithOneFinding();

        expect(await recordedFired()).toEqual([]);
    });

    it('runs without a recorder (evals build the provider without one)', async () => {
        judged([RULE_UUID], []);

        await expect(
            providerWith(undefined).execute(boundaryInput() as any),
        ).resolves.toEqual(expect.objectContaining({ suggestions: [] }));
    });
});
