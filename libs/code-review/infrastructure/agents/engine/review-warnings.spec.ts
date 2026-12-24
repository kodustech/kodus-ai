import {
    crossRepoUnavailableWarning,
    dedupReviewWarnings,
    buildProviderFallbackWarning,
    buildRuleContextUnavailableWarning,
    buildRuleJudgedOnDiffWarning,
    buildBadFixDowngradedWarning,
    buildCallGraphFailedWarning,
    buildConfigFileKeysIgnoredWarning,
    buildKodyRulesPartialWarning,
    formatConfigFileNotice,
    buildPathMismatchWarning,
    buildSandboxUnavailableWarning,
    withFallbackWarnings,
    buildHeavyLensesFailedWarning,
    formatHeavyLensesNotices,
    type ReviewWarning,
} from '@libs/code-review/infrastructure/agents/engine/review-warnings';

const w = (
    kind: ReviewWarning['kind'],
    overrides: Partial<ReviewWarning> = {},
): ReviewWarning => ({
    kind,
    reason: 'small_context_window',
    contextWindowTokens: 16_000,
    modelName: 'llama',
    ...overrides,
});

describe('dedupReviewWarnings', () => {
    it('returns empty array unchanged', () => {
        expect(dedupReviewWarnings([])).toEqual([]);
    });

    it('folds identical (kind, modelName, contextWindowTokens) into one entry', () => {
        const out = dedupReviewWarnings([
            w('PROMPT_COMPACTED'),
            w('PROMPT_COMPACTED'),
            w('PROMPT_COMPACTED'),
        ]);
        expect(out).toHaveLength(1);
        expect(out[0].kind).toBe('PROMPT_COMPACTED');
    });

    it('preserves both reasons when evidence times out and a rule shard fails', () => {
        const reasons = ['evidence_deadline', 'judge_shard_failed'] as const;
        const notices = reasons.map((reason) =>
            w('KODY_RULES_PARTIAL', { reason }),
        );
        const actual = dedupReviewWarnings([...notices, ...notices]);
        expect(actual.map(({ reason }) => reason)).toEqual(reasons);
    });

    it('keeps separate entries when modelName differs (multi-agent runs with different BYOK roles)', () => {
        const out = dedupReviewWarnings([
            w('PROMPT_COMPACTED', { modelName: 'llama-a' }),
            w('PROMPT_COMPACTED', { modelName: 'llama-b' }),
        ]);
        expect(out).toHaveLength(2);
    });

    it('preserves order of first occurrence', () => {
        const out = dedupReviewWarnings([
            w('HEAVY_PASSES_SKIPPED'),
            w('PROMPT_COMPACTED'),
            w('HEAVY_PASSES_SKIPPED'),
        ]);
        expect(out.map((x) => x.kind)).toEqual([
            'HEAVY_PASSES_SKIPPED',
            'PROMPT_COMPACTED',
        ]);
    });

    it('merges `detail` strings when folding — distinct details preserved, comma-joined', () => {
        const out = dedupReviewWarnings([
            w('LOW_SIGNAL_FILES_DROPPED', {
                detail: 'foo.test.ts',
                agentName: 'bug',
            }),
            w('LOW_SIGNAL_FILES_DROPPED', {
                detail: 'bar.test.ts',
                agentName: 'security',
            }),
            w('LOW_SIGNAL_FILES_DROPPED', {
                detail: 'foo.test.ts',
                agentName: 'performance',
            }),
        ]);
        expect(out).toHaveLength(1);
        expect(out[0].detail).toBe('foo.test.ts, bar.test.ts');
    });

    it('drops agentName on merged entries (cross-agent warning is not agent-specific)', () => {
        const out = dedupReviewWarnings([
            w('PROMPT_COMPACTED', { agentName: 'bug' }),
            w('PROMPT_COMPACTED', { agentName: 'security' }),
        ]);
        expect(out).toHaveLength(1);
        expect(out[0].agentName).toBeUndefined();
    });
});

describe('buildProviderFallbackWarning', () => {
    it('builds a PROVIDER_FALLBACK notice naming the failed + used models', () => {
        const warning = buildProviderFallbackWarning({
            failedModel: 'openai_compatible:kimi-bad',
            usedModel: 'openai_compatible:kimi-good',
            agentName: 'generalist',
        });
        expect(warning.kind).toBe('PROVIDER_FALLBACK');
        expect(warning.reason).toBe('provider_failover');
        expect(warning.modelName).toBe('openai_compatible:kimi-good');
        expect(warning.detail).toContain('kimi-bad');
        expect(warning.detail).toContain('kimi-good');
        expect(warning.contextWindowTokens).toBe(0);
    });

    it('folds per-agent fallback notices into one dashboard entry', () => {
        const out = dedupReviewWarnings([
            buildProviderFallbackWarning({
                failedModel: 'main',
                usedModel: 'fb',
                agentName: 'generalist',
            }),
            buildProviderFallbackWarning({
                failedModel: 'main',
                usedModel: 'fb',
                agentName: 'kody-rules',
            }),
        ]);
        expect(out).toHaveLength(1);
        expect(out[0].kind).toBe('PROVIDER_FALLBACK');
        expect(out[0].agentName).toBeUndefined();
    });
});

describe('buildRuleContextUnavailableWarning', () => {
    it('carries the skipped rule titles as structured data, not only inside `detail`', () => {
        const warning = buildRuleContextUnavailableWarning({
            skippedRuleTitles: ['No god objects', 'Repository per aggregate'],
            modelName: 'gemini',
            agentName: 'kody-rules',
        });
        expect(warning.kind).toBe('RULE_CONTEXT_UNAVAILABLE');
        expect(warning.ruleTitles).toEqual([
            'No god objects',
            'Repository per aggregate',
        ]);
        expect(warning.detail).toContain('2 Kody Rule(s)');
    });

    it('unions rule titles when two emitters fold into one entry', () => {
        const out = dedupReviewWarnings([
            buildRuleContextUnavailableWarning({
                skippedRuleTitles: ['A', 'B'],
                modelName: 'gemini',
                agentName: 'kody-rules',
            }),
            buildRuleContextUnavailableWarning({
                skippedRuleTitles: ['B', 'C'],
                modelName: 'gemini',
                agentName: 'kody-rules-2',
            }),
        ]);
        expect(out).toHaveLength(1);
        expect(out[0].ruleTitles).toEqual(['A', 'B', 'C']);
    });

    it.each([
        ['git_host_blocked', "the Git host refused Kodus's network"],
        ['repository_access', "the Git host refused Kodus's credentials"],
        ['sandbox_unavailable', 'no copy of the repository could be prepared'],
        ['lookup_failed', 'reading the repository failed'],
    ] as const)(
        'names why the rules were skipped when the cause is %s',
        (cause, words) => {
            const warning = buildRuleContextUnavailableWarning({
                skippedRuleTitles: ['No god objects'],
                cause,
                modelName: 'gemini',
            });
            expect(warning.reason).toBe(cause);
            expect(warning.detail).toContain(words);
            expect(warning.detail).toContain('No god objects');
        },
    );

    it('says on which files a rule judged elsewhere was not evaluated', () => {
        const warning = buildRuleContextUnavailableWarning({
            skippedRuleTitles: ['No god objects', 'Hooks stay pure'],
            cause: 'lookup_failed',
            partialRules: {
                'Hooks stay pure': { files: ['src/a.ts', 'src/b.ts'], of: 10 },
            },
            modelName: 'gemini',
        });
        expect(warning.ruleSkippedFiles).toEqual({
            'Hooks stay pure': {
                skipped: 2,
                of: 10,
                files: ['src/a.ts', 'src/b.ts'],
            },
        });
        expect(warning.detail).toContain(
            'Hooks stay pure (not evaluated on 2 of 10 files: src/a.ts, src/b.ts)',
        );
        expect(warning.detail).not.toContain('No god objects (');
    });

    it('names at most five of the files in the detail', () => {
        const files = Array.from({ length: 7 }, (_, i) => `src/f${i}.ts`);
        const warning = buildRuleContextUnavailableWarning({
            skippedRuleTitles: ['A'],
            cause: 'lookup_failed',
            partialRules: { A: { files, of: 9 } },
            modelName: 'gemini',
        });
        expect(warning.detail).toContain(
            'A (not evaluated on 7 of 9 files: src/f0.ts, src/f1.ts, src/f2.ts, src/f3.ts, src/f4.ts and 2 more)',
        );
    });

    it('keeps a rule one emitter skipped everywhere skipped everywhere when merged', () => {
        const out = dedupReviewWarnings([
            buildRuleContextUnavailableWarning({
                skippedRuleTitles: ['A', 'B'],
                cause: 'lookup_failed',
                partialRules: {
                    A: { files: ['src/a.ts'], of: 2 },
                    B: { files: ['src/b.ts'], of: 3 },
                },
                modelName: 'gemini',
            }),
            buildRuleContextUnavailableWarning({
                skippedRuleTitles: ['A'],
                cause: 'lookup_failed',
                modelName: 'gemini',
            }),
        ]);
        expect(out).toHaveLength(1);
        expect(out[0].ruleTitles).toEqual(['A', 'B']);
        expect(out[0].ruleSkippedFiles).toEqual({
            B: { skipped: 1, of: 3, files: ['src/b.ts'] },
        });
    });

    it('lists a rule named like an Object property as skipped everywhere', () => {
        const warning = buildRuleContextUnavailableWarning({
            skippedRuleTitles: ['constructor', 'B'],
            cause: 'lookup_failed',
            partialRules: { B: { files: ['src/b.ts'], of: 3 } },
            modelName: 'gemini',
        });
        expect(warning.detail).toBe(
            '2 Kody Rule(s) were not evaluated because reading the repository failed during this review: constructor, B (not evaluated on 1 of 3 files: src/b.ts)',
        );
    });

    it('drops the partial count of a rule named like an Object property that another emitter skipped everywhere', () => {
        const out = dedupReviewWarnings([
            buildRuleContextUnavailableWarning({
                skippedRuleTitles: ['toString', 'B'],
                cause: 'lookup_failed',
                partialRules: {
                    toString: { files: ['src/a.ts'], of: 2 },
                    B: { files: ['src/b.ts'], of: 3 },
                },
                modelName: 'gemini',
            }),
            buildRuleContextUnavailableWarning({
                skippedRuleTitles: ['toString', 'B'],
                cause: 'lookup_failed',
                partialRules: { B: { files: ['src/b.ts'], of: 3 } },
                modelName: 'gemini',
            }),
        ]);
        expect(out[0].ruleSkippedFiles).toEqual({
            B: { skipped: 1, of: 3, files: ['src/b.ts'] },
        });
    });

    it('keeps rules skipped for different causes apart', () => {
        const out = dedupReviewWarnings([
            buildRuleContextUnavailableWarning({
                skippedRuleTitles: ['A'],
                cause: 'repository_access',
                modelName: 'gemini',
            }),
            buildRuleContextUnavailableWarning({
                skippedRuleTitles: ['B'],
                cause: 'lookup_failed',
                modelName: 'gemini',
            }),
        ]);
        expect(out.map((w) => [w.reason, w.ruleTitles])).toEqual([
            ['repository_access', ['A']],
            ['lookup_failed', ['B']],
        ]);
    });

    it("does not alias the caller's array into the warning", () => {
        const titles = ['A'];
        const warning = buildRuleContextUnavailableWarning({
            skippedRuleTitles: titles,
            modelName: 'gemini',
        });
        titles.push('B');
        expect(warning.ruleTitles).toEqual(['A']);
    });
});

describe('buildRuleJudgedOnDiffWarning (#2947)', () => {
    it('records which rules were judged on the diff alone, and where, for the app', () => {
        const warning = buildRuleJudgedOnDiffWarning({
            rules: [
                {
                    title: 'Hooks stay pure',
                    files: ['src/a.tsx', 'src/b.tsx', 'src/c.tsx'],
                    of: 4,
                },
            ],
            modelName: 'gemini',
            agentName: 'kody-rules',
        });
        expect(warning).toMatchObject({
            kind: 'RULE_JUDGED_ON_DIFF',
            reason: 'no_symbol_to_search',
            ruleTitles: ['Hooks stay pure'],
            agentName: 'kody-rules',
        });
        expect(warning.detail).toContain('judged on the diff alone');
        expect(warning.detail).toContain(
            'Hooks stay pure (3 of 4 files: src/a.tsx, src/b.tsx, src/c.tsx)',
        );
    });
});

describe('buildBadFixDowngradedWarning', () => {
    it('reports the downgraded count in `detail`', () => {
        const warning = buildBadFixDowngradedWarning({
            count: 3,
            modelName: 'gemini',
            agentName: 'bug',
        });
        expect(warning.kind).toBe('BAD_FIX_DOWNGRADED');
        expect(warning.reason).toBe('unusable_fix');
        expect(warning.detail).toContain('3 suggestion(s)');
    });

    it('merges counts from two agents into one dashboard entry via dedup', () => {
        const out = dedupReviewWarnings([
            buildBadFixDowngradedWarning({
                count: 2,
                modelName: 'gemini',
                agentName: 'bug',
            }),
            buildBadFixDowngradedWarning({
                count: 1,
                modelName: 'gemini',
                agentName: 'security',
            }),
        ]);
        expect(out).toHaveLength(1);
        expect(out[0].agentName).toBeUndefined();
    });
});

describe('losses a review used to record only in its logs (#2066)', () => {
    it("says why the sandbox was missing when the cause is the team's to act on", () => {
        const generic = buildSandboxUnavailableWarning({ modelName: 'm' });
        const withCause = buildSandboxUnavailableWarning({
            modelName: 'm',
            cause: 'The fixed outbound IP is available on the Teams and Enterprise plans.',
        });
        expect(withCause.reason).toBe('sandbox_unavailable');
        expect(withCause.detail).toContain(generic.detail);
        expect(withCause.detail).toContain('Teams and Enterprise');
    });

    it('names each loss with its own cause, not a small context window', () => {
        const all = [
            buildSandboxUnavailableWarning({ modelName: 'gpt-4.1' }),
            buildCallGraphFailedWarning({ modelName: 'gpt-4.1' }),
            buildPathMismatchWarning({
                count: 2,
                modelName: 'gpt-4.1',
                agentName: 'bug',
            }),
            buildKodyRulesPartialWarning({
                failed: 1,
                total: 3,
                modelName: 'gpt-4.1',
                agentName: 'kody-rules',
            }),
        ];

        expect(all.map((x) => [x.kind, x.reason])).toEqual([
            ['SANDBOX_UNAVAILABLE', 'sandbox_unavailable'],
            ['CALLGRAPH_FAILED', 'callgraph_failed'],
            ['SUGGESTIONS_DROPPED_PATH_MISMATCH', 'path_mismatch'],
            ['KODY_RULES_PARTIAL', 'judge_shard_failed'],
        ]);
        expect(all.every((x) => x.contextWindowTokens === 0)).toBe(true);
        expect(all[2].detail).toContain('bug: 2 finding(s)');
        expect(all[3].detail).toContain('1 of 3 Kody Rules check(s)');
    });

    it("keeps each agent's path drops when they fold together", () => {
        const [merged] = dedupReviewWarnings([
            buildPathMismatchWarning({
                count: 1,
                modelName: 'gpt-4.1',
                agentName: 'bug',
            }),
            buildPathMismatchWarning({
                count: 1,
                modelName: 'gpt-4.1',
                agentName: 'security',
            }),
        ]);

        expect(merged.detail).toContain('bug: 1');
        expect(merged.detail).toContain('security: 1');
    });
});

describe('withFallbackWarnings', () => {
    it('leaves the warnings untouched when nothing failed over', () => {
        const warnings = [w('PROMPT_COMPACTED')];
        expect(withFallbackWarnings(warnings, [])).toBe(warnings);
        expect(withFallbackWarnings(undefined, [])).toBeUndefined();
    });

    it('adds one fallback warning per model the review fell back to', () => {
        const out = withFallbackWarnings(
            [w('PROMPT_COMPACTED')],
            [
                { failedModel: 'claude-opus', usedModel: 'gpt-4.1' },
                { failedModel: 'claude-opus', usedModel: 'gpt-4.1' },
            ],
        );

        expect(out?.map((x) => x.kind)).toEqual([
            'PROMPT_COMPACTED',
            'PROVIDER_FALLBACK',
        ]);
        expect(out?.[1].detail).toBe(
            'main provider claude-opus failed; review ran on fallback gpt-4.1',
        );
    });
});

describe('crossRepoUnavailableWarning', () => {
    const base = {
        configured: 2,
        gateActive: true,
        hasAccess: false,
        hasCheckout: false,
        modelName: 'm',
    };

    it('warns when the boundary gate armed linked repos but there is no checkout', () => {
        const warning = crossRepoUnavailableWarning(base);
        expect(warning?.kind).toBe('CROSS_REPO_UNAVAILABLE');
        expect(warning?.detail).toContain('2 linked repositories');
    });

    it.each([
        ['nothing is linked', { configured: 0 }],
        ['the gate did not arm', { gateActive: false }],
        ['the linked repos were read', { hasAccess: true }],
        [
            'a checkout existed (another cause, logged elsewhere)',
            { hasCheckout: true },
        ],
    ])('stays silent when %s', (_label, over) => {
        expect(
            crossRepoUnavailableWarning({ ...base, ...over }),
        ).toBeUndefined();
    });
});

describe('kodus-config.yml keys set in the app', () => {
    it('names customAgents and knowledge, in that order', () => {
        const warning = buildConfigFileKeysIgnoredWarning([
            'knowledge',
            'version',
            'customAgents',
        ]);
        expect(warning).toMatchObject({
            kind: 'CONFIG_FILE_KEY_IGNORED',
            reason: 'config_file',
        });
        expect(warning?.detail).toBe(
            'kodus-config.yml: customAgents is not read from this file; configure custom agents in the app. ' +
                'kodus-config.yml: knowledge is not read from this file; link skills and docs to a custom agent in the app.',
        );
    });

    it('says nothing for a file without them', () => {
        expect(buildConfigFileKeysIgnoredWarning(undefined)).toBeUndefined();
        expect(
            buildConfigFileKeysIgnoredWarning(['version', 'legacyTeamFlag']),
        ).toBeUndefined();
    });

    it('renders the notice for the PR and nothing for other warnings', () => {
        const notice = formatConfigFileNotice([
            buildConfigFileKeysIgnoredWarning(['customAgents'])!,
        ]);
        expect(notice).toBe(
            '\n\n> ⚠️ kodus-config.yml: customAgents is not read from this file; configure custom agents in the app.',
        );
        expect(
            formatConfigFileNotice([w('PROMPT_COMPACTED', { detail: 'x' })]),
        ).toBe('');
        expect(formatConfigFileNotice(undefined)).toBe('');
    });
});

describe('heavy lenses failed (#2364)', () => {
    const lenses = (ids: string[]) => ids.map((id) => `lens-${id}`);
    const NINE = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'];
    const warn = (failed: string[], ran: string[], modelName = 'gpt-x') =>
        buildHeavyLensesFailedWarning({
            failed: lenses(failed),
            ran: lenses(ran),
            modelName,
        });

    it('counts the failed lenses of those that ran', () => {
        const [line] = formatHeavyLensesNotices([
            warn(['a', 'b', 'c'], NINE.slice(3)),
        ]);
        expect(line).toBe(
            'Heavy review: 3 of 9 specialist lenses failed, so their findings are missing.',
        );
    });

    it('says the generalist is alone only when no lens ran in any batch', () => {
        const [line] = formatHeavyLensesNotices([warn(NINE, [])]);
        expect(line).toBe(
            'Heavy review: all 9 specialist lenses failed; the findings come from the generalist alone.',
        );
    });

    it('9 lenses failing in one batch and running in another is "on part of the PR"', () => {
        const [line] = formatHeavyLensesNotices([warn(NINE, NINE)]);
        expect(line).toBe(
            'Heavy review: 9 of 9 specialist lenses failed on part of the PR, so their findings there are missing.',
        );
    });

    it('splits the mixed case', () => {
        const [line] = formatHeavyLensesNotices([
            warn(['a', 'b'], ['a', ...NINE.slice(2)]),
        ]);
        expect(line).toBe(
            'Heavy review: 2 of 9 specialist lenses failed, 1 of them on part of the PR, so their findings are missing.',
        );
    });

    it('names the model and the failed lenses in detail, never an error text', () => {
        const warning = warn(['a', 'b', 'c'], NINE.slice(3));
        expect(warning.detail).toBe(
            'gpt-x: 3 of 9 specialist lenses failed, so their findings are missing. Failed: a, b, c.',
        );
        expect(warning).toEqual({
            kind: 'HEAVY_LENSES_FAILED',
            reason: 'lens_failed',
            contextWindowTokens: 0,
            modelName: 'gpt-x',
            detail: warning.detail,
            lensesFailed: ['a', 'b', 'c'],
            lensesRan: ['d', 'e', 'f', 'g', 'h', 'i'],
            agentName: undefined,
        });
    });

    it('dedup unions the labels per model and rebuilds detail', () => {
        const out = dedupReviewWarnings([
            warn(['a'], NINE.slice(1)),
            warn(['b'], ['a', ...NINE.slice(2)]),
            warn(['z'], NINE, 'other-model'),
        ]);
        expect(out).toHaveLength(2);
        expect(out[0]).toMatchObject({
            modelName: 'gpt-x',
            lensesFailed: ['a', 'b'],
        });
        expect(out[0].detail).toBe(
            'gpt-x: 2 of 9 specialist lenses failed on part of the PR, so their findings there are missing. Failed: a, b.',
        );
    });

    it('Ultra gets one line per model', () => {
        const lines = formatHeavyLensesNotices(
            [warn(NINE, [], 'model-a'), warn(['a'], NINE.slice(1), 'model-b')],
            { ultra: true },
        );
        expect(lines).toEqual([
            "Ultra review: on model-a, all 9 specialist lenses failed; that model's findings come from its generalist alone.",
            'Ultra review: on model-b, 1 of 9 specialist lenses failed, so their findings are missing.',
        ]);
    });

    it('keeps Markdown, mentions and line breaks of a model name out of the Ultra line', () => {
        const [line] = formatHeavyLensesNotices(
            [warn(['a'], NINE.slice(1), 'evil`@team [x](http://e)\n**y**')],
            { ultra: true },
        );
        expect(line).toBe(
            'Ultra review: on evilteam xhttp://ey, 1 of 9 specialist lenses failed, so their findings are missing.',
        );
    });

    it('keeps underscores out and the distinguishing tail of a long model name', () => {
        const long = `provider_${'x'.repeat(100)}-v1`;
        const [line] = formatHeavyLensesNotices([warn(['a'], NINE.slice(1), long)], {
            ultra: true,
        });
        expect(line).toBe(
            `Ultra review: on provider-${'x'.repeat(31)}...${'x'.repeat(34)}-v1, 1 of 9 specialist lenses failed, so their findings are missing.`,
        );
    });

    it('says nothing without a failed lens', () => {
        expect(formatHeavyLensesNotices([w('PROMPT_COMPACTED')])).toEqual([]);
        expect(formatHeavyLensesNotices(undefined)).toEqual([]);
    });
});
