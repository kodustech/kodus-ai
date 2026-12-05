import { convertToUnifiedDiffWithLineNumbers } from '@libs/common/utils/patch';
import {
    judgeKodyRulesSharded,
    PR_DESCRIPTION_BUDGET_CHARS,
    buildShardViolationsWireSchema,
    shardViolationsSchema,
    shardViolationsWireSchema,
    RunJudge,
    RawShardViolation,
    FILE_CONTENT_BUDGET_CHARS,
} from './kody-rules-sharded.judge';
import { KodyRulesScope } from '@libs/kodyRules/domain/interfaces/kodyRules.interface';

// The one genuinely-new runtime risk in the wired provider is the ZOD schema
// (passed to PromptRunnerService.builder().setParser(ParserType.ZOD, ...))
// parsing the model's JSON. The builder/run chain itself is generic infra used
// by every agent. These pin the schema contract against realistic responses.
//
// Rules are presented to the model with 1-based indices ([1], [2], …) and the
// model echoes that index in `ruleId`, NOT the 36-char UUID it used to copy —
// indices are the class of token LLMs corrupt (see #1170), so we removed them
// from the round-trip entirely and resolve index→uuid in code.
describe('shardViolationsSchema — model JSON parsing', () => {
    it('parses a well-formed file-level response with a numeric ruleId', () => {
        const r = shardViolationsSchema.parse({
            violations: [
                {
                    ruleId: 1,
                    relevantLinesStart: 42,
                    relevantLinesEnd: 42,
                    existingCode: 'console.log(x)',
                    suggestionContent: 'WHAT/WHY/HOW',
                    oneSentenceSummary: 'no console',
                },
            ],
        });
        expect(r.violations).toHaveLength(1);
        expect(r.violations[0].ruleId).toBe(1);
    });

    it('coerces a stringified index ("2") to a number', () => {
        const r = shardViolationsSchema.parse({
            violations: [{ ruleId: '2', suggestionContent: 'x' }],
        });
        expect(r.violations[0].ruleId).toBe(2);
    });

    it('tolerates a UUID string in ruleId (fallback echo path)', () => {
        const r = shardViolationsSchema.parse({
            violations: [
                { ruleId: 'a-b-c-uuid', suggestionContent: 'needs a test' },
            ],
        });
        expect(r.violations[0].ruleId).toBe('a-b-c-uuid');
    });

    it('defaults to an empty array when the model returns {} or empty', () => {
        expect(shardViolationsSchema.parse({}).violations).toEqual([]);
        expect(
            shardViolationsSchema.parse({ violations: [] }).violations,
        ).toEqual([]);
    });

    it('rejects a violation missing the required ruleId/suggestionContent', () => {
        expect(() =>
            shardViolationsSchema.parse({
                violations: [{ relevantLinesStart: 1 }],
            }),
        ).toThrow();
        expect(() =>
            shardViolationsSchema.parse({ violations: [{ ruleId: 1 }] }),
        ).toThrow();
    });

    it('strips extra unknown keys and keeps the real violation', () => {
        const r = shardViolationsSchema.safeParse({
            violations: [{ ruleId: 1, suggestionContent: 'x', foo: 1, bar: 2 }],
            meta: 'ignored',
        } as any);
        expect(r.success).toBe(true);
        expect(r.success && r.data.violations).toHaveLength(1);
    });

    // OpenAI structured outputs (strict json_schema) reject any schema whose
    // `required` array doesn't list EVERY key in `properties` — every shard
    // silently errored for BYOK-OpenAI orgs (found live in QA). This pins the
    // ACTUAL wire schema the provider sends (shardViolationsWireSchema), not
    // a local re-derivation: the first fix attempt passed the zod object and
    // the AI SDK's input-side conversion silently re-dropped the preprocess
    // fields from `required`, recreating the 400 in production.
    it('wire schema is OpenAI-strict compatible: every property is required', () => {
        const wire = (shardViolationsWireSchema as any).jsonSchema;
        const items = wire.properties.violations.items;
        expect([...(items.required ?? [])].sort()).toEqual(
            Object.keys(items.properties).sort(),
        );
        // and the array itself is required at the top level
        expect(wire.required).toContain('violations');
    });

    describe('wire validate() on an off-schema shard reply', () => {
        const violation = { ruleId: 'r-1', suggestionContent: 'x' };
        const validate = (v: unknown) =>
            (shardViolationsWireSchema as any).validate(v);

        it.each([
            ['{result:D}', { result: { violations: [violation] } }],
            ['{data:D}', { data: { violations: [violation] } }],
            [
                '{result:{result:D}}',
                { result: { result: { violations: [violation] } } },
            ],
            ['{content:D}', { content: { violations: [violation] } }],
            ['{"0":D}', { '0': { violations: [violation] } }],
            ['{Violations:[…]}', { Violations: [violation] }],
            ['{issues:[…]}', { issues: [violation] }],
            ['a single bare violation', violation],
        ])('recovers the violation from %s', (_label, value) => {
            const r = validate(value);
            expect(r.success).toBe(true);
            expect(r.value.violations).toHaveLength(1);
            expect(r.value.violations[0].ruleId).toBe('r-1');
        });

        it.each([
            ['an {error} object', { error: 'rate limited', code: 429 }],
            [
                'a provider envelope',
                { choices: [{ message: { content: '{"violations":[]}' } }] },
            ],
            ['an unknown key', { answer: 'no violations found' }],
        ])('rejects %s instead of reading it as a clean shard', (_l, value) => {
            expect(validate(value).success).toBe(false);
        });

        it('keeps every violation of an index-keyed reply {"0":v,"1":v}', () => {
            const r = validate({
                '0': violation,
                '1': { ...violation, ruleId: 'r-2' },
            });
            expect(r.success).toBe(true);
            expect(r.value.violations.map((v: any) => v.ruleId)).toEqual([
                'r-1',
                'r-2',
            ]);
        });

        it('reports a recovery and a rejection to the caller, nothing for a canonical reply', () => {
            const events: any[] = [];
            const schema = buildShardViolationsWireSchema((e) =>
                events.push(e),
            );
            const check = (v: unknown) => (schema as any).validate(v);

            check({ violations: [violation] });
            expect(events).toEqual([]);

            check({ result: { violations: [violation] } });
            check({ error: 'rate limited', code: 429 });
            expect(events).toEqual([
                { kind: 'recovered', reason: 'unwrapped-result' },
                { kind: 'rejected', keys: ['error', 'code'] },
            ]);
        });

        it('still reads {} and {violations:[]} as a clean shard', () => {
            expect(validate({}).value.violations).toEqual([]);
            expect(validate({ violations: [] }).value.violations).toEqual([]);
        });
    });

    it('wire schema validate() applies the lenient zod parse (missing keys → null)', () => {
        const result = (shardViolationsWireSchema as any).validate({
            violations: [{ ruleId: 1, suggestionContent: 'x' }],
        });
        expect(result.success).toBe(true);
        expect(result.value.violations[0].relevantLinesStart).toBeNull();
    });

    it('accepts strict-provider output where inapplicable keys are null', () => {
        const r = shardViolationsSchema.parse({
            violations: [
                {
                    ruleId: 1,
                    relevantLinesStart: null,
                    relevantLinesEnd: null,
                    language: null,
                    existingCode: null,
                    improvedCode: null,
                    suggestionContent: 'x',
                    oneSentenceSummary: null,
                },
            ],
        });
        expect(r.violations).toHaveLength(1);
        expect(r.violations[0].relevantLinesStart).toBeNull();
    });

    it('still tolerates lenient providers that omit the nullable keys entirely', () => {
        const r = shardViolationsSchema.parse({
            violations: [{ ruleId: 2, suggestionContent: 'x' }],
        });
        expect(r.violations).toHaveLength(1);
        expect(r.violations[0].relevantLinesStart).toBeNull();
    });

    it('coerces a numeric-string line number instead of failing the shard', () => {
        const r = shardViolationsSchema.parse({
            violations: [
                {
                    ruleId: 1,
                    relevantLinesStart: '42',
                    relevantLinesEnd: ' 43 ',
                    suggestionContent: 'x',
                },
            ],
        });
        expect(r.violations[0].relevantLinesStart).toBe(42);
        expect(r.violations[0].relevantLinesEnd).toBe(43);
    });

    it('line coercion does NOT turn null/empty-string into 0', () => {
        // z.coerce.number() would coerce both to 0 — the null this wire
        // format deliberately produces must survive as null.
        const r = shardViolationsSchema.parse({
            violations: [
                { ruleId: 1, relevantLinesStart: null, suggestionContent: 'x' },
            ],
        });
        expect(r.violations[0].relevantLinesStart).toBeNull();
        expect(() =>
            shardViolationsSchema.parse({
                violations: [
                    {
                        ruleId: 1,
                        relevantLinesStart: '',
                        suggestionContent: 'x',
                    },
                ],
            }),
        ).toThrow();
    });

    it('rejects a WRONG-typed nullable field instead of silently nulling it', () => {
        // missing → null is a wire-format concession; a type mismatch is
        // model garbage and must fail parse (visible via the shard-error
        // log), not degrade to a violation with its line silently dropped.
        expect(() =>
            shardViolationsSchema.parse({
                violations: [
                    {
                        ruleId: 1,
                        relevantLinesStart: 'abc',
                        suggestionContent: 'x',
                    },
                ],
            }),
        ).toThrow();
    });
});

const file = (filename: string, patch: string): any => ({
    filename,
    patchWithLinesStr: patch,
    patch,
});

// A fake runJudge that returns canned raw violations (as the model would emit
// them — a `ruleId` index, or a UUID string on the fallback path) for a given
// (file, ruleId) pair. Lets us assert the deterministic orchestration —
// including index→uuid resolution — without a live model.
function fakeJudge(
    hits: Record<string, Array<{ ruleId: number | string; line?: number }>>,
): {
    run: RunJudge;
    calls: Array<{ filename: string | null; ruleUuids: string[] }>;
} {
    const calls: Array<{ filename: string | null; ruleUuids: string[] }> = [];
    const run: RunJudge = async ({ filename, ruleUuids }) => {
        calls.push({ filename, ruleUuids });
        const key = filename ?? '__PR__';
        return (hits[key] || []).map((h): RawShardViolation => ({
            ruleId: h.ruleId,
            relevantLinesStart: h.line ?? 1,
            suggestionContent: 'x',
            oneSentenceSummary: 's',
        }));
    };
    return { run, calls };
}

describe('judgeKodyRulesSharded — rule activity', () => {
    it('reports the rules of completed shards as evaluated and the rules with a violation as fired', async () => {
        const { run } = fakeJudge({ 'src/a.ts': [{ ruleId: 1 }] });
        const res = await judgeKodyRulesSharded({
            changedFiles: [file('src/a.ts', '1 +x'), file('src/b.py', '1 +y')],
            rules: [
                { uuid: 'ts-rule', title: 't', rule: 'r', path: '**/*.ts' },
                { uuid: 'quiet', title: 'q', rule: 'r' },
                { uuid: 'rb-rule', title: 'rb', rule: 'r', path: '**/*.rb' },
                {
                    uuid: 'pr-rule',
                    title: 'p',
                    rule: 'r',
                    scope: KodyRulesScope.PULL_REQUEST,
                },
            ],
            runJudge: run,
        });

        expect([...res.evaluatedRuleUuids].sort()).toEqual([
            'pr-rule',
            'quiet',
            'ts-rule',
        ]);
        expect(res.firedRuleUuids).toEqual(['ts-rule']);
    });

    it('does not count the rules of a failed shard as evaluated', async () => {
        const run: RunJudge = async ({ filename }) => {
            if (filename === 'src/a.ts') throw new Error('llm blew up');
            if (filename === null) throw new Error('pr shard blew up');
            return [];
        };
        const res = await judgeKodyRulesSharded({
            changedFiles: [file('src/a.ts', '1 +x'), file('src/b.py', '1 +y')],
            rules: [
                { uuid: 'ts-rule', title: 't', rule: 'r', path: '**/*.ts' },
                { uuid: 'py-rule', title: 'p', rule: 'r', path: '**/*.py' },
                {
                    uuid: 'pr-rule',
                    title: 'p',
                    rule: 'r',
                    scope: KodyRulesScope.PULL_REQUEST,
                },
            ],
            runJudge: run,
            concurrency: 1,
        });

        expect(res.evaluatedRuleUuids).toEqual(['py-rule']);
        expect(res.firedRuleUuids).toEqual([]);
    });

    it('does not count a detector rule whose detector found nothing', async () => {
        const { run } = fakeJudge({});
        const res = await judgeKodyRulesSharded({
            changedFiles: [file('src/a.ts', '1 +x')],
            rules: [
                {
                    uuid: 'mechanical',
                    title: 'm',
                    rule: 'r',
                    detector: { pattern: 'console\\.log' } as any,
                },
            ],
            runJudge: run,
            detectorHits: new Map(),
        });

        expect(res.evaluatedRuleUuids).toEqual([]);
    });
});

describe('judgeKodyRulesSharded — deterministic file×rule sweep (#1449)', () => {
    it('keeps repository evidence instructions on semantic and PR shards', async () => {
        const runJudge = jest.fn(async (_shard: Parameters<RunJudge>[0]) => []);
        await judgeKodyRulesSharded({
            changedFiles: [
                file('src/a.ts', '1 +console.log(1);'),
                file('test/b.spec.ts', '1 +assert(result);'),
            ],
            rules: [
                {
                    uuid: 'detector',
                    path: 'src/**',
                    detector: { type: 'regex', pattern: 'console' },
                },
                {
                    uuid: 'semantic',
                    path: 'test/**',
                    rule: 'Assert the output.',
                },
                {
                    uuid: 'pr',
                    scope: KodyRulesScope.PULL_REQUEST,
                    rule: 'Check the intent.',
                },
            ],
            detectorHits: new Map([['detector', new Map([['src/a.ts', [1]]])]]),
            runJudge,
        });
        expect(runJudge.mock.calls).toHaveLength(3);
        for (const [shard] of runJudge.mock.calls) {
            const verifyRepositoryFacts = shard.filename !== 'src/a.ts';
            expect(shard.verifyRepositoryFacts).toBe(verifyRepositoryFacts);
            expect(shard.system.includes('needsRepositoryEvidence')).toBe(
                verifyRepositoryFacts,
            );
            expect(shard.user.includes('needsRepositoryEvidence')).toBe(
                verifyRepositoryFacts,
            );
        }
    });

    it('issues one shard per changed file that has applicable rules', async () => {
        const { run, calls } = fakeJudge({});
        const res = await judgeKodyRulesSharded({
            changedFiles: [
                file('src/a.ts', '1 +const x: any = 1;'),
                file('src/b.ts', '1 +ok();'),
            ],
            rules: [
                {
                    uuid: 'r1',
                    title: 'no any',
                    rule: 'no any',
                    path: '**/*.ts',
                },
            ],
            runJudge: run,
        });
        // both files match **/*.ts → 2 shards, no PR shard
        expect(res.shardsRun).toBe(2);
        expect(calls.map((c) => c.filename).sort()).toEqual([
            'src/a.ts',
            'src/b.ts',
        ]);
    });

    it('applies the path filter: a file that matches no rule path is not sharded', async () => {
        const { run, calls } = fakeJudge({});
        const res = await judgeKodyRulesSharded({
            changedFiles: [
                file('src/a.ts', '1 +x'),
                file('docs/readme.md', '1 +hi'),
            ],
            rules: [{ uuid: 'r1', title: 't', rule: 'r', path: '**/*.ts' }],
            runJudge: run,
        });
        expect(res.shardsRun).toBe(1);
        expect(calls[0].filename).toBe('src/a.ts');
    });

    it('resolves the ruleId index to the real uuid and anchors the violation to its file', async () => {
        const { run } = fakeJudge({ 'src/a.ts': [{ ruleId: 1, line: 5 }] });
        const res = await judgeKodyRulesSharded({
            changedFiles: [file('src/a.ts', '5 +bad')],
            rules: [{ uuid: 'r1', title: 't', rule: 'r', path: '**/*.ts' }],
            runJudge: run,
        });
        expect(res.violations).toHaveLength(1);
        expect(res.violations[0].relevantFile).toBe('src/a.ts');
        expect(res.violations[0].ruleUuid).toBe('r1');
        expect(res.violations[0].relevantLinesStart).toBe(5);
    });

    it('maps each index to the corresponding rule when a shard has several rules', async () => {
        const { run } = fakeJudge({
            'src/a.ts': [{ ruleId: 2 }, { ruleId: 1 }],
        });
        const res = await judgeKodyRulesSharded({
            changedFiles: [file('src/a.ts', '1 +x')],
            rules: [
                { uuid: 'first', title: 't', rule: 'r', path: '**/*.ts' },
                { uuid: 'second', title: 't', rule: 'r', path: '**/*.ts' },
            ],
            runJudge: run,
        });
        expect(res.violations.map((v) => v.ruleUuid).sort()).toEqual([
            'first',
            'second',
        ]);
    });

    it('drops a violation whose ruleId is out of range (hallucinated index)', async () => {
        const { run } = fakeJudge({
            'src/a.ts': [
                { ruleId: 1 },
                { ruleId: 5 },
                { ruleId: 0 },
                { ruleId: -3 },
                { ruleId: '7' },
            ],
        });
        const res = await judgeKodyRulesSharded({
            changedFiles: [file('src/a.ts', '1 +x')],
            rules: [{ uuid: 'r1', title: 't', rule: 'r', path: '**/*.ts' }],
            runJudge: run,
        });
        expect(res.violations.map((v) => v.ruleUuid)).toEqual(['r1']);
    });

    // #1170 fallback: if the model reverts to echoing the UUID instead of the
    // index, we still accept an exact match and recover a lightly-corrupted one
    // (edit distance ≤ 2 to exactly one shard rule) rather than dropping it.
    it('accepts a UUID echoed in ruleId, recovering a one-char corruption', async () => {
        const realUuid = '43063446-b519-4acc-9c4d-cc9eb8773a92';
        const corrupted = '43063446-b519-4acc-9c4d-cceb8773a92'; // '9' dropped
        const { run } = fakeJudge({ 'src/a.ts': [{ ruleId: corrupted }] });
        const res = await judgeKodyRulesSharded({
            changedFiles: [file('src/a.ts', '1 +x')],
            rules: [{ uuid: realUuid, title: 't', rule: 'r', path: '**/*.ts' }],
            runJudge: run,
        });
        expect(res.violations).toHaveLength(1);
        expect(res.violations[0].ruleUuid).toBe(realUuid);
    });

    it('drops an echoed UUID that is ambiguous between two rules', async () => {
        const { run } = fakeJudge({ 'src/a.ts': [{ ruleId: 'id-x' }] });
        const res = await judgeKodyRulesSharded({
            changedFiles: [file('src/a.ts', '1 +x')],
            rules: [
                { uuid: 'id-a', title: 't', rule: 'r', path: '**/*.ts' },
                { uuid: 'id-b', title: 't', rule: 'r', path: '**/*.ts' },
            ],
            runJudge: run,
        });
        expect(res.violations).toHaveLength(0);
    });

    // A malformed entry (model omitted ruleId, or echoed the old `ruleUuid`
    // key) must be skipped on its own — not throw and take the whole shard's
    // real violations down with it via the per-shard try/catch.
    it('drops a malformed violation (missing ruleId) without discarding the rest of the shard', async () => {
        const run: RunJudge = async () => [
            { suggestionContent: 'no ruleId here' } as any,
            { ruleUuid: 'r1', suggestionContent: 'old key echoed' } as any,
            { ruleId: 1, relevantLinesStart: 3, suggestionContent: 'valid' },
        ];
        const res = await judgeKodyRulesSharded({
            changedFiles: [file('src/a.ts', '3 +bad')],
            rules: [{ uuid: 'r1', title: 't', rule: 'r', path: '**/*.ts' }],
            runJudge: run,
        });
        expect(res.shardsErrored).toBe(0);
        expect(res.violations).toHaveLength(1);
        expect(res.violations[0].ruleUuid).toBe('r1');
    });

    it('runs PR-scope rules in a single whole-PR shard (no relevantFile)', async () => {
        const { run, calls } = fakeJudge({ __PR__: [{ ruleId: 1 }] });
        const res = await judgeKodyRulesSharded({
            changedFiles: [file('src/a.ts', '1 +x'), file('src/b.ts', '1 +y')],
            rules: [
                {
                    uuid: 'pr1',
                    title: 'must have tests',
                    rule: 'every PR needs a test',
                    scope: KodyRulesScope.PULL_REQUEST,
                },
            ],
            runJudge: run,
        });
        // only the PR shard runs (no file-scope rules)
        expect(res.shardsRun).toBe(1);
        expect(calls[0].filename).toBeNull();
        expect(res.violations).toHaveLength(1);
        expect(res.violations[0].ruleUuid).toBe('pr1');
        expect(res.violations[0].relevantFile).toBeUndefined();
    });

    it('sends selected patches to the PR-scope shard and labels an incremental round', async () => {
        // Regression guard: the sharded refactor originally sent only file
        // NAMES to the PR shard, blinding content-dependent PR-scope rules
        // (the migration-safety rule missed 100% across every model — it
        // could not see `add_index` vs `create_table`). The old agentic path
        // saw the patches; the PR shard must too.
        let prUser = '';
        const run: RunJudge = async ({ filename, user }) => {
            if (filename === null) prUser = user;
            return [];
        };
        await judgeKodyRulesSharded({
            incrementalDiff: true,
            prFilePaths: ['src/odd\n```.ts'],
            changedFiles: [
                file(
                    'db/migrate/add_index.rb',
                    '6 +    add_index :cases, %i[provider_id last_digested_at]',
                ),
                file('app/models/case.rb', '3 +  belongs_to :provider'),
            ],
            rules: [
                {
                    uuid: 'pr1',
                    title: 'migration safety',
                    rule: 'index changes on existing tables need concurrently',
                    scope: KodyRulesScope.PULL_REQUEST,
                },
            ],
            runJudge: run,
        });
        expect(prUser).toContain('add_index :cases');
        expect(prUser).toContain('belongs_to :provider');
        expect(prUser).toContain('Incremental round');
        expect(prUser).toContain('````\n"src/odd\\n```.ts"\n````');
        expect(prUser).not.toMatch(/full diff of every/i);
    });

    it('degrades an over-budget file to a name-only marker in the PR shard (never silently)', async () => {
        let prUser = '';
        const run: RunJudge = async ({ filename, user }) => {
            if (filename === null) prUser = user;
            return [];
        };
        await judgeKodyRulesSharded({
            changedFiles: [
                file('src/huge.ts', '1 +' + 'x'.repeat(200_000)),
                file('src/small.ts', '1 +const a = 1;'),
            ],
            rules: [
                {
                    uuid: 'pr1',
                    title: 't',
                    rule: 'r',
                    scope: KodyRulesScope.PULL_REQUEST,
                },
            ],
            runJudge: run,
        });
        expect(prUser).toContain(
            "## file: 'src/huge.ts' (diff omitted — PR diff budget exceeded)",
        );
        expect(prUser).toContain('const a = 1;');
    });

    it('counts a shard error without aborting the sweep', async () => {
        let n = 0;
        const run: RunJudge = async ({ filename }) => {
            n++;
            if (filename === 'src/a.ts') throw new Error('llm blew up');
            return [{ ruleId: 1, suggestionContent: 'x' } as RawShardViolation];
        };
        const res = await judgeKodyRulesSharded({
            changedFiles: [file('src/a.ts', '1 +x'), file('src/b.ts', '1 +y')],
            rules: [{ uuid: 'r1', title: 't', rule: 'r', path: '**/*.ts' }],
            runJudge: run,
            concurrency: 1,
        });
        expect(res.shardsRun).toBe(2);
        expect(res.shardsErrored).toBe(1);
        expect(res.violations).toHaveLength(1); // only src/b.ts survived
    });

    it('logs WHY a shard failed instead of swallowing the error', async () => {
        const warn = jest.fn();
        const run: RunJudge = async () => {
            throw new Error(
                "Invalid schema for response_format 'response': Missing 'relevantLinesStart'.",
            );
        };
        await judgeKodyRulesSharded({
            changedFiles: [file('src/a.ts', '1 +x')],
            rules: [{ uuid: 'r1', title: 't', rule: 'r', path: '**/*.ts' }],
            runJudge: run,
            logger: { warn },
        });
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0].message).toContain(
            'Invalid schema for response_format',
        );
        expect(warn.mock.calls[0][0].message).toContain('src/a.ts');
        // SimpleLogger.shouldSkipLog silently drops entries whose context is
        // undefined — without this the warning never reaches production logs.
        expect(warn.mock.calls[0][0].context).toBe('kody-rules-sharded');
    });

    // ── language templating (customer-reported) ───────────────────────
    // Neither shard prompt had any language templating: a PR-scope kody-rules
    // finding's suggestionContent shipped in raw English regardless of the
    // org's configured Kody Language. `languageLabel` (resolved upstream via
    // prompt-builder.ts's resolveLanguageLabel — the same helper every other
    // review agent uses) must reach BOTH the file-shard and PR-shard user
    // prompts, and must be a no-op (byte-identical prompt) when absent.
    describe('languageLabel — respond-in-language instruction (customer-reported)', () => {
        it('includes a respond-in-language instruction in the FILE-shard user prompt when languageLabel is set', async () => {
            let fileUser = '';
            const run: RunJudge = async ({ filename, user }) => {
                if (filename === 'src/a.ts') fileUser = user;
                return [];
            };
            await judgeKodyRulesSharded({
                changedFiles: [file('src/a.ts', '1 +const x: any = 1;')],
                rules: [
                    {
                        uuid: 'r1',
                        title: 'no any',
                        rule: 'no any',
                        path: '**/*.ts',
                    },
                ],
                runJudge: run,
                languageLabel: 'Portuguese (Brazil)',
            });
            expect(fileUser).toContain('Respond in Portuguese (Brazil)');
            expect(fileUser).toContain('suggestionContent');
        });

        it('includes a respond-in-language instruction in the PR-shard user prompt when languageLabel is set', async () => {
            let prUser = '';
            const run: RunJudge = async ({ filename, user }) => {
                if (filename === null) prUser = user;
                return [];
            };
            await judgeKodyRulesSharded({
                changedFiles: [file('src/a.ts', '1 +x')],
                rules: [
                    {
                        uuid: 'pr1',
                        title: 'must have tests',
                        rule: 'every PR needs a test',
                        scope: KodyRulesScope.PULL_REQUEST,
                    },
                ],
                runJudge: run,
                languageLabel: 'Portuguese (Brazil)',
            });
            expect(prUser).toContain('Respond in Portuguese (Brazil)');
        });

        it('FILE-shard prompt is byte-identical to no-languageLabel behavior when languageLabel is omitted', async () => {
            let withLabelOmitted = '';
            let withLabelUndefined = '';
            const runA: RunJudge = async ({ user }) => {
                withLabelOmitted = user;
                return [];
            };
            const runB: RunJudge = async ({ user }) => {
                withLabelUndefined = user;
                return [];
            };
            const changedFiles = [file('src/a.ts', '1 +const x: any = 1;')];
            const rules = [
                {
                    uuid: 'r1',
                    title: 'no any',
                    rule: 'no any',
                    path: '**/*.ts',
                },
            ];
            await judgeKodyRulesSharded({
                changedFiles,
                rules,
                runJudge: runA,
            });
            await judgeKodyRulesSharded({
                changedFiles,
                rules,
                runJudge: runB,
                languageLabel: undefined,
            });
            expect(withLabelOmitted).not.toContain('Respond in');
            expect(withLabelOmitted).toBe(withLabelUndefined);
        });

        it('PR-shard prompt is byte-identical to no-languageLabel behavior when languageLabel is omitted', async () => {
            let withLabelOmitted = '';
            let withLabelUndefined = '';
            const runA: RunJudge = async ({ filename, user }) => {
                if (filename === null) withLabelOmitted = user;
                return [];
            };
            const runB: RunJudge = async ({ filename, user }) => {
                if (filename === null) withLabelUndefined = user;
                return [];
            };
            const changedFiles = [file('src/a.ts', '1 +x')];
            const rules = [
                {
                    uuid: 'pr1',
                    title: 'must have tests',
                    rule: 'every PR needs a test',
                    scope: KodyRulesScope.PULL_REQUEST,
                },
            ];
            await judgeKodyRulesSharded({
                changedFiles,
                rules,
                runJudge: runA,
            });
            await judgeKodyRulesSharded({
                changedFiles,
                rules,
                runJudge: runB,
                languageLabel: null,
            });
            expect(withLabelOmitted).not.toContain('Respond in');
            expect(withLabelOmitted).toBe(withLabelUndefined);
        });
    });

    describe('previousDecisions — prior-round memory (issue #1313 Fase 1b)', () => {
        const decision = (over: Record<string, unknown> = {}) => ({
            suggestionId: 'sug-1',
            relevantFile: 'src/a.ts',
            suggestionContent: 'Use const instead of let.',
            label: 'bug',
            outcome: 'implemented' as const,
            decidedAt: '2026-01-01T00:00:00.000Z',
            ...over,
        });

        // #2020: a violation repeated after the code moved to another file
        // must still be recognized — every shard sees the PR's history.
        it("gives the FILE shard the PR's whole history, not only its own file", async () => {
            let fileUser = '';
            const run: RunJudge = async ({ filename, user }) => {
                if (filename === 'src/a.ts') fileUser = user;
                return [];
            };
            await judgeKodyRulesSharded({
                changedFiles: [file('src/a.ts', '1 +let x = 1;')],
                rules: [{ uuid: 'r1', title: 't', rule: 'r', path: '**/*.ts' }],
                runJudge: run,
                previousDecisions: [
                    decision({
                        relevantFile: 'src/a.ts',
                        suggestionContent: 'SAME FILE',
                    }),
                    decision({
                        suggestionId: 'sug-2',
                        relevantFile: 'src/other.ts',
                        suggestionContent: 'OTHER FILE',
                    }),
                ],
            });
            expect(fileUser).toContain('<PreviousReviewDecisions>');
            expect(fileUser).toContain('SAME FILE');
            expect(fileUser).toContain('OTHER FILE');
        });

        // #2039: round A was a Kody Rule finding; a rule finding that revises an
        // earlier suggestion must be able to say which one.
        it('a violation can name the earlier suggestion it revises; null means none', async () => {
            const run: RunJudge = async () =>
                [
                    {
                        ruleId: 1,
                        relevantLinesStart: 1,
                        relevantLinesEnd: 1,
                        suggestionContent: 'revises',
                        improvedCode: 'y',
                        revisesSuggestionId: 'sug-1',
                    },
                    {
                        ruleId: 1,
                        relevantLinesStart: 1,
                        relevantLinesEnd: 1,
                        suggestionContent: 'fresh',
                        improvedCode: 'z',
                        revisesSuggestionId: null,
                    },
                ] as RawShardViolation[];
            const out = await judgeKodyRulesSharded({
                changedFiles: [file('src/a.ts', '1 +x')],
                rules: [{ uuid: 'r1', title: 't', rule: 'r', path: '**/*.ts' }],
                runJudge: run,
                previousDecisions: [decision({ relevantFile: 'src/a.ts' })],
            });
            const byText = Object.fromEntries(
                out.violations.map((v) => [v.suggestionContent, v]),
            );
            expect(byText.revises.revisesSuggestionId).toBe('sug-1');
            expect('revisesSuggestionId' in byText.fresh).toBe(false);
            expect(shardViolationsWireSchema.jsonSchema).toMatchObject({
                properties: {
                    violations: {
                        items: {
                            required: expect.arrayContaining([
                                'revisesSuggestionId',
                            ]),
                        },
                    },
                },
            });
        });

        it('gives the PR shard the FULL list — file-level AND PR-level', async () => {
            let prUser = '';
            const run: RunJudge = async ({ filename, user }) => {
                if (filename === null) prUser = user;
                return [];
            };
            await judgeKodyRulesSharded({
                changedFiles: [file('src/a.ts', '1 +x')],
                rules: [
                    {
                        uuid: 'pr1',
                        title: 'must have tests',
                        rule: 'every PR needs a test',
                        scope: KodyRulesScope.PULL_REQUEST,
                    },
                ],
                runJudge: run,
                previousDecisions: [
                    decision({
                        relevantFile: 'src/a.ts',
                        suggestionContent: 'FILE-LEVEL decision',
                    }),
                    decision({
                        suggestionId: 'sug-2',
                        relevantFile: undefined,
                        suggestionContent: 'PR-LEVEL decision',
                        outcome: 'pending' as const,
                    }),
                ],
            });
            expect(prUser).toContain('FILE-LEVEL decision');
            expect(prUser).toContain('PR-LEVEL decision');
            expect(prUser).toContain('PR-level (judges the diff as a whole');
        });

        it('omits the block entirely when previousDecisions is absent (backward compatible)', async () => {
            let fileUser = '';
            const run: RunJudge = async ({ user }) => {
                fileUser = user;
                return [];
            };
            await judgeKodyRulesSharded({
                changedFiles: [file('src/a.ts', '1 +x')],
                rules: [{ uuid: 'r1', title: 't', rule: 'r', path: '**/*.ts' }],
                runJudge: run,
            });
            expect(fileUser).not.toContain('<PreviousReviewDecisions>');
        });

        // Kody PR #1895 review, confirmed real: relevantFile is LLM-produced
        // free text on both sides — a strict equality match (as this shard
        // used before) silently drops the evidence on a leading-'./' or
        // slash-style mismatch between rounds, reopening the #1313 symptom.
        it('matches the FILE shard through normalizePath, not strict equality', async () => {
            let fileUser = '';
            const run: RunJudge = async ({ filename, user }) => {
                if (filename === 'src/a.ts') fileUser = user;
                return [];
            };
            await judgeKodyRulesSharded({
                changedFiles: [file('src/a.ts', '1 +let x = 1;')],
                rules: [{ uuid: 'r1', title: 't', rule: 'r', path: '**/*.ts' }],
                runJudge: run,
                previousDecisions: [
                    decision({
                        relevantFile: './src/A.ts',
                        suggestionContent: 'NORMALIZED MATCH',
                    }),
                ],
            });
            expect(fileUser).toContain('NORMALIZED MATCH');
        });
    });

    it('normalizes null violation fields to absent keys (strict-provider output)', async () => {
        const run: RunJudge = async () => [
            {
                ruleId: 1,
                relevantLinesStart: null,
                relevantLinesEnd: null,
                language: null,
                existingCode: null,
                improvedCode: null,
                suggestionContent: 'x',
                oneSentenceSummary: null,
            } as RawShardViolation,
        ];
        const res = await judgeKodyRulesSharded({
            changedFiles: [file('src/a.ts', '1 +x')],
            rules: [{ uuid: 'r1', title: 't', rule: 'r', path: '**/*.ts' }],
            runJudge: run,
        });
        expect(res.violations).toHaveLength(1);
        const v = res.violations[0] as any;
        expect(v.ruleUuid).toBe('r1');
        expect('relevantLinesStart' in v).toBe(false);
        expect('oneSentenceSummary' in v).toBe(false);
        expect(v.suggestionContent).toBe('x');
    });
});

describe('judgeKodyRulesSharded — input edge cases', () => {
    it('runs no shard for an empty PR or an empty rule set', async () => {
        const empty = {
            violations: [],
            shardsRun: 0,
            shardsErrored: 0,
            evaluatedRuleUuids: [],
            firedRuleUuids: [],
            referenceStats: {
                shards: 0,
                entries: 0,
                chars: 0,
                perUnitCopies: 0,
            },
            promptCacheStats: {
                fileShards: 0,
                groups: 0,
                sharedGroups: 0,
                siblings: 0,
                siblingsAfterLeader: 0,
                siblingsEarly: 0,
                idleWaits: 0,
                idleWaitMs: 0,
                leadersReleasedAtAnswer: 0,
                leaderHandovers: 0,
            },
        };
        const noFiles = fakeJudge({});
        expect(
            await judgeKodyRulesSharded({
                changedFiles: [],
                rules: [{ uuid: 'r1', title: 't', rule: 'r', path: '**/*.ts' }],
                runJudge: noFiles.run,
            }),
        ).toEqual(empty);
        expect(noFiles.calls).toHaveLength(0);

        expect(
            await judgeKodyRulesSharded({
                changedFiles: [file('src/a.ts', '1 +x')],
                rules: [],
                runJudge: fakeJudge({}).run,
            }),
        ).toEqual(empty);
    });

    it('input items with null/undefined required fields do not crash the boundary', async () => {
        // rule missing uuid → its ruleUuids slot is '' → a violation for it is
        // dropped (unmappable) rather than throwing; a null-patch file yields an
        // empty diff and still shards cleanly.
        const nullPatchFile: any = {
            filename: 'src/a.ts',
            patch: null,
            patchWithLinesStr: null,
        };
        const { run } = fakeJudge({ 'src/a.ts': [{ ruleId: 1 }] });
        const res = await judgeKodyRulesSharded({
            changedFiles: [nullPatchFile],
            rules: [{ title: 't', rule: 'r', path: '**/*.ts' } as any], // no uuid
            runJudge: run,
        });
        expect(res.shardsRun).toBe(1);
        expect(res.shardsErrored).toBe(0);
        expect(res.violations).toHaveLength(0); // uuid-less rule → dropped, not thrown
    });

    it('file exactly at the PR diff budget is INCLUDED; one char over is OMITTED', async () => {
        const atBudget = '\n'.repeat(150_000); // exactly PR_SHARD_DIFF_BUDGET_CHARS
        const overBudget = '\n'.repeat(150_001);
        let includedPrompt = '';
        let omittedPrompt = '';
        const runInc: RunJudge = async ({ filename, user }) => {
            if (filename === null) includedPrompt = user;
            return [];
        };
        const runOmit: RunJudge = async ({ filename, user }) => {
            if (filename === null) omittedPrompt = user;
            return [];
        };
        const prRule = {
            uuid: 'pr1',
            title: 't',
            rule: 'r',
            scope: KodyRulesScope.PULL_REQUEST,
        };
        await judgeKodyRulesSharded({
            changedFiles: [file('src/at.ts', atBudget)],
            rules: [prRule],
            runJudge: runInc,
        });
        await judgeKodyRulesSharded({
            changedFiles: [file('src/over.ts', overBudget)],
            rules: [prRule],
            runJudge: runOmit,
        });
        expect(includedPrompt).not.toContain(
            'diff omitted — PR diff budget exceeded',
        );
        expect(omittedPrompt).toContain(
            "## file: 'src/over.ts' (diff omitted — PR diff budget exceeded)",
        );
    });
});

// ── #1831: what the shard ASKS FOR determines what a finding looks like ─────
describe('#1831 — the file-shard prompt asks for a complete, applicable finding', () => {
    const captureUser = async (rules: any[]) => {
        let user = '';
        const runJudge: RunJudge = async (args) => {
            user = args.user;
            return [];
        };
        await judgeKodyRulesSharded({
            changedFiles: [
                {
                    filename: 'app/models/user.rb',
                    patchWithLinesStr: '3 +    return false if x == nil',
                } as any,
            ],
            rules,
            runJudge,
        });
        return user;
    };

    it('asks for improvedCode and language, which the wire schema has always required', () => {
        // Both keys are REQUIRED by shardViolationsWireSchema, but the return
        // template never showed them, so models filled them with null and every
        // sharded kody-rules finding shipped with no fix to apply and no
        // language for the diff block. #1831 needs a detector-derived finding to
        // carry an applicable improvedCode; those now come through this shard,
        // so asking here fixes the whole stream.
        return captureUser([
            { uuid: 'r1', title: 't', rule: 'no nil compare' },
        ]).then((user) => {
            expect(user).toContain('"improvedCode"');
            expect(user).toContain('"language"');
            // null stays legal: a rule like "use the structured logger" has no
            // line-level replacement the model can write without knowing the
            // project's logger, and inventing one is worse than omitting it.
            expect(user).toMatch(
                /use null only when the fix cannot be expressed/,
            );
        });
    });

    it('tells the model to strip the diff prefix from existingCode', () => {
        // Without this, models copy the shard line verbatim — `266 +  console.log(`
        // — and the '+' leaks into the published comment and into anchoring.
        return captureUser([
            { uuid: 'r1', title: 't', rule: 'no nil compare' },
        ]).then((user) => {
            expect(user).toMatch(/strip the line-number and '\+' prefix/);
        });
    });

    it('keeps the candidate block out of a purely semantic shard', () => {
        // No detector rules in the review = byte-identical prompt to before
        // #1831, so nothing regresses for the orgs that have no T0 rules.
        return captureUser([
            { uuid: 'r1', title: 't', rule: 'no nil compare' },
        ]).then((user) => {
            expect(user).not.toContain('<Candidates>');
        });
    });
});

// ── #1826: the file shard is told what the PR was trying to do ──────────────
// The PR-scope shard has always received the title and description; the file
// shard — the overwhelming majority of calls — never did, so it judged every
// rule blind to the change's purpose. Derived from spec.md's P1 intent story:
//   KRC-23  title AND description reach every file-shard prompt
//   KRC-24  a description over the budget is truncated AND marked
//   KRC-25  empty title + empty description -> byte-identical prompt
describe('#1826 — the file shard receives the PR intent', () => {
    const captureFileUser = async (over: Record<string, unknown> = {}) => {
        let user = '';
        const runJudge: RunJudge = async ({ filename, user: u }) => {
            if (filename === 'src/orders/order-mapper.ts') user = u;
            return [];
        };
        await judgeKodyRulesSharded({
            changedFiles: [
                file(
                    'src/orders/order-mapper.ts',
                    "3 +import { formatDate } from '../shared/date';",
                ),
            ],
            rules: [
                {
                    uuid: 'r1',
                    title: 'No unused imports',
                    rule: 'Remove imports that are not used in the file.',
                },
            ],
            runJudge,
            ...over,
        });
        return user;
    };

    it('carries the PR title into the file-shard prompt', async () => {
        const user = await captureFileUser({
            prTitle:
                'refactor(orders): move date formatting to the shared helper',
            prBody: 'Drop the inline toLocaleDateString call.',
        });
        expect(user).toContain(
            '<PR title="refactor(orders): move date formatting to the shared helper">',
        );
    });

    it('truncates a description at the 1,000-character budget AND marks the cut', async () => {
        const body = 'x'.repeat(3000);
        const user = await captureFileUser({
            prTitle: 'fix: slider',
            prBody: body,
        });

        expect(user).toContain(`Description: ${'x'.repeat(1000)}\n`);
        expect(user).toContain('… (description truncated at 1000 characters)');
        // exactly 1,000 body characters survive, not 1,001 and not 3,000
        expect(user).not.toContain('x'.repeat(1001));
    });

    it('keeps a description at exactly the budget whole and unmarked', async () => {
        const body = 'y'.repeat(1000);
        const user = await captureFileUser({
            prTitle: 'fix: slider',
            prBody: body,
        });

        expect(user).toContain(`Description: ${body}`);
        expect(user).not.toContain('description truncated');
    });

    it('renders an empty description as (empty) when only the title is set', async () => {
        const user = await captureFileUser({ prTitle: 'fix: slider' });
        expect(user).toContain('Description: (empty)');
    });

    it('FILE-shard prompt is byte-identical when title and description are both empty', async () => {
        const withNeither = await captureFileUser();
        const withEmptyStrings = await captureFileUser({
            prTitle: '',
            prBody: '',
        });
        const withWhitespace = await captureFileUser({
            prTitle: '   ',
            prBody: '\n  \n',
        });

        expect(withNeither).not.toContain('<PR title=');
        expect(withEmptyStrings).toBe(withNeither);
        expect(withWhitespace).toBe(withNeither);
    });
});

// ── QA 2026-11-21: a PR-level rule reads the whole description ──────────────
// A rule about the description ("has a test plan section") was judged on its
// first 1,000 characters, so a section further down read as missing.
describe('the PR-scope shard reads the whole description', () => {
    const capturePrUser = async (prBody: string) => {
        let prUser = '';
        const runJudge: RunJudge = async ({ filename, user }) => {
            if (filename === null) prUser = user;
            return [];
        };
        await judgeKodyRulesSharded({
            changedFiles: [file('src/a.ts', '1 +x')],
            rules: [
                {
                    uuid: 'pr1',
                    title: 'Test plan in the description',
                    rule: 'The PR description has a "Test plan" section.',
                    scope: KodyRulesScope.PULL_REQUEST,
                },
            ],
            runJudge,
            prTitle: 'fix: slider',
            prBody,
        });
        return prUser;
    };

    it('keeps a section that starts past the 1,000th character', async () => {
        const body = `${'Context. '.repeat(200)}\n## Test plan\nRan the suite.`;
        const prUser = await capturePrUser(body);

        expect(prUser).toContain('<PR title="fix: slider">');
        expect(prUser).toContain(`\n\`\`\`\n${body}\n\`\`\`\n`);
        expect(prUser).not.toContain('The description was cut');
    });

    it('cuts at PR_DESCRIPTION_BUDGET_CHARS and says so outside the description', async () => {
        const prUser = await capturePrUser(
            'z'.repeat(PR_DESCRIPTION_BUDGET_CHARS + 500),
        );

        expect(prUser).toContain(
            `${'z'.repeat(PR_DESCRIPTION_BUDGET_CHARS)}\n\`\`\`\nThe description was cut at ${PR_DESCRIPTION_BUDGET_CHARS} characters`,
        );
        expect(prUser).not.toContain(
            'z'.repeat(PR_DESCRIPTION_BUDGET_CHARS + 1),
        );
    });

    it('keeps a pasted cut note inside the description, where it reports nothing', async () => {
        const note = `The description was cut at ${PR_DESCRIPTION_BUDGET_CHARS} characters: the rest was not shown, so nothing can be judged missing from it.`;
        const body = `Short summary.\n\`\`\`\n${note}`;
        const prUser = await capturePrUser(body);

        const fence = '````';
        expect(prUser).toContain(`${fence}\n${body}\n${fence}\n`);
        expect(
            prUser.slice(prUser.indexOf(`${body}\n${fence}`) + body.length),
        ).not.toContain('The description was cut');
    });

    it('reports the length it kept when the cut backs off a surrogate pair', async () => {
        const prUser = await capturePrUser(
            `${'a'.repeat(PR_DESCRIPTION_BUDGET_CHARS - 1)}😀${'b'.repeat(10)}`,
        );

        expect(prUser).toContain(
            `The description was cut at ${PR_DESCRIPTION_BUDGET_CHARS - 1} characters`,
        );
    });
});

// ── #1826: a shard finding carries a checkable claim ────────────────────────
// The judge is the only place a finding can declare WHAT it asserts about the
// repository; without that declaration the claim checker has nothing to
// refute. Derived from spec.md's P1 claim story:
//   KRC-03  a violation carrying a verifiable claim reaches the checker typed
//   KRC-09  a malformed or empty claim degrades to `none` (publish unchanged)
//   KRC-21  a claim naming an empty/whitespace target names nothing
// The wire-shape assertions exist because a nested claim object or a
// non-required key 400s EVERY shard for BYOK-OpenAI orgs (#1523/#1526).
describe('#1826 — a shard finding carries a checkable claim', () => {
    const claimKeys = ['claimKind', 'claimSymbol', 'claimPath'];

    it('keeps every claim key in the wire schema required array', () => {
        const wire = (shardViolationsWireSchema as any).jsonSchema;
        const items = wire.properties.violations.items;
        for (const key of claimKeys) {
            expect(items.properties[key]).toBeDefined();
            expect(items.required).toContain(key);
        }
    });

    it('makes every claim key nullable via anyOf, not optional', () => {
        const wire = (shardViolationsWireSchema as any).jsonSchema;
        const items = wire.properties.violations.items;
        for (const key of claimKeys) {
            const branches = items.properties[key].anyOf;
            expect(Array.isArray(branches)).toBe(true);
            expect(branches).toContainEqual({ type: 'null' });
        }
    });

    it('keeps the claim fields flat — no nested claim object', () => {
        const wire = (shardViolationsWireSchema as any).jsonSchema;
        const items = wire.properties.violations.items;
        expect(items.properties.claim).toBeUndefined();
        expect(items.properties.claimKind.type).not.toBe('object');
    });

    it('parses a well-formed claim through to the typed value', () => {
        const r = shardViolationsSchema.parse({
            violations: [
                {
                    ruleId: 1,
                    suggestionContent: 'x',
                    claimKind: 'unused',
                    claimSymbol: 'formatDate',
                    claimPath: 'src/shared/date.ts',
                },
            ],
        });
        expect(r.violations[0].claimKind).toBe('unused');
        expect(r.violations[0].claimSymbol).toBe('formatDate');
        expect(r.violations[0].claimPath).toBe('src/shared/date.ts');
    });

    it('parses an off-vocabulary claim kind as none instead of failing the shard', () => {
        const r = shardViolationsSchema.parse({
            violations: [
                { ruleId: 1, suggestionContent: 'x', claimKind: 'shadowed' },
                { ruleId: 1, suggestionContent: 'y', claimKind: 42 as any },
            ],
        });
        expect(r.violations).toHaveLength(2);
        expect(r.violations[0].claimKind).toBe('none');
        // a non-string is not a claim at all — same absent semantics as every
        // other nullable key on this schema
        expect(r.violations[1].claimKind).toBeNull();
    });

    it('parses an empty or whitespace-only claim kind as none', () => {
        const r = shardViolationsSchema.parse({
            violations: [
                { ruleId: 1, suggestionContent: 'x', claimKind: '' },
                { ruleId: 1, suggestionContent: 'y', claimKind: '   ' },
            ],
        });
        expect(r.violations[0].claimKind).toBe('none');
        expect(r.violations[1].claimKind).toBe('none');
    });

    it('normalizes a claim kind the model cased or padded differently', () => {
        const r = shardViolationsSchema.parse({
            violations: [
                { ruleId: 1, suggestionContent: 'x', claimKind: ' Unused ' },
            ],
        });
        expect(r.violations[0].claimKind).toBe('unused');
    });

    it('collapses an empty or whitespace-only claim target to null', () => {
        const r = shardViolationsSchema.parse({
            violations: [
                {
                    ruleId: 1,
                    suggestionContent: 'x',
                    claimKind: 'unused',
                    claimSymbol: '   ',
                    claimPath: '',
                },
            ],
        });
        expect(r.violations[0].claimSymbol).toBeNull();
        expect(r.violations[0].claimPath).toBeNull();
    });

    it('trims a padded claim target so grep gets the bare symbol', () => {
        const r = shardViolationsSchema.parse({
            violations: [
                {
                    ruleId: 1,
                    suggestionContent: 'x',
                    claimKind: 'unused',
                    claimSymbol: '  formatDate  ',
                },
            ],
        });
        expect(r.violations[0].claimSymbol).toBe('formatDate');
    });

    it('still parses a shard whose findings carry no claim at all', () => {
        const r = shardViolationsSchema.parse({
            violations: [{ ruleId: 1, suggestionContent: 'x' }],
        });
        expect(r.violations[0].claimKind).toBeNull();
        expect(r.violations[0].claimSymbol).toBeNull();
        expect(r.violations[0].claimPath).toBeNull();
    });

    it('resolves the claim onto the returned violation', async () => {
        const runJudge: RunJudge = async () => [
            {
                ruleId: 1,
                suggestionContent: 'x',
                claimKind: 'unused',
                claimSymbol: 'formatDate',
            } as RawShardViolation,
        ];
        const res = await judgeKodyRulesSharded({
            changedFiles: [file('src/a.ts', '1 +x')],
            rules: [{ uuid: 'r1', title: 't', rule: 'no unused imports' }],
            runJudge,
        });
        expect(res.violations[0].claimKind).toBe('unused');
        expect(res.violations[0].claimSymbol).toBe('formatDate');
    });

    it('asks the file shard for the claim, its vocabulary and its target', async () => {
        let user = '';
        const runJudge: RunJudge = async (args) => {
            user = args.user;
            return [];
        };
        await judgeKodyRulesSharded({
            changedFiles: [file('src/a.ts', '1 +x')],
            rules: [{ uuid: 'r1', title: 't', rule: 'r' }],
            runJudge,
        });
        expect(user).toContain('"claimKind"');
        expect(user).toContain('"claimSymbol"');
        expect(user).toContain('"claimPath"');
        expect(user).toMatch(/"unused".+"missing".+"duplicate".+"none"/);
        // the deterrent: an unchecked claim is worse than no claim
        expect(user).toMatch(
            /CHECKED against the repository and the finding is dropped/,
        );
    });

    it('drops null claim keys from the resolved violation (strict-provider output)', async () => {
        const runJudge: RunJudge = async () => [
            {
                ruleId: 1,
                suggestionContent: 'x',
                claimKind: null,
                claimSymbol: null,
                claimPath: null,
            } as RawShardViolation,
        ];
        const res = await judgeKodyRulesSharded({
            changedFiles: [file('src/a.ts', '1 +x')],
            rules: [{ uuid: 'r1', title: 't', rule: 'r' }],
            runJudge,
        });
        expect(res.violations[0]).not.toHaveProperty('claimKind');
        expect(res.violations[0]).not.toHaveProperty('claimSymbol');
        expect(res.violations[0]).not.toHaveProperty('claimPath');
    });
});

// ── #1826: the shard is shown the context a rule declared it needs ──────────
// Retrieved slices are evidence for judging the diff, never a place to hunt
// for violations — every line in them sits OUTSIDE the hunks. Derived from
// spec.md's P2 story:
//   KRC-18  evidence outside the diff hunks must not be reported as a violation
//   KRC-30  the block states what the retrieval cannot see and names
//           "no violation here" as a normal outcome
describe('#1826 — the file shard is shown the retrieved context', () => {
    const slice = (over: Record<string, unknown> = {}) => ({
        kind: 'symbol-references' as const,
        label: 'repository occurrences of `formatDate`',
        content: 'src/reports/pdf.ts:44:  formatDate(order.createdAt)',
        truncated: false,
        ...over,
    });

    const captureFileUser = async (over: Record<string, unknown> = {}) => {
        let user = '';
        const runJudge: RunJudge = async ({ filename, user: u }) => {
            if (filename === 'src/orders/order-mapper.ts') user = u;
            return [];
        };
        await judgeKodyRulesSharded({
            changedFiles: [
                file(
                    'src/orders/order-mapper.ts',
                    "3 +import { formatDate } from '../shared/date';",
                ),
            ],
            rules: [
                {
                    uuid: 'r1',
                    title: 'No unused imports',
                    rule: 'Remove imports that are not used in the file.',
                },
            ],
            runJudge,
            ...over,
        });
        return user;
    };

    it('renders each slice with its label and content', async () => {
        const user = await captureFileUser({
            contextSlices: new Map([['src/orders/order-mapper.ts', [slice()]]]),
        });

        expect(user).toContain('<Context>');
        expect(user).toContain('- repository occurrences of `formatDate`:');
        expect(user).toContain(
            'src/reports/pdf.ts:44:  formatDate(order.createdAt)',
        );
        expect(user).toContain('</Context>');
    });

    it('forbids reporting a violation that rests on ANOTHER file (KRC-18)', async () => {
        const user = await captureFileUser({
            contextSlices: new Map([['src/orders/order-mapper.ts', [slice()]]]),
        });

        expect(user).toContain(
            'The repository slices above are NOT part of this pull request.',
        );
        expect(user).toContain(
            'Never report a violation whose evidence lies in them',
        );
    });

    // The opposite instruction, and it has to be: a `full-file` slice is the
    // rest of the file the diff edits, and the rules that ask for it are about
    // a property of the whole — length, a repeated block, a symbol used further
    // down. Their evidence necessarily sits outside the hunk, so the KRC-18
    // wording above would forbid the very finding they exist to make. Measured
    // before this split: "the function is too long" fired 1 time in 5 with the
    // whole file already on the page.
    const wholeFileSlice = () => ({
        kind: 'full-file' as const,
        label: 'the whole of src/orders/order-mapper.ts',
        content: 'export class OrderMapper {}',
        truncated: false,
    });

    it('tells the judge a whole-file rule MAY rest on lines outside the hunk', async () => {
        const user = await captureFileUser({
            contextSlices: new Map([
                ['src/orders/order-mapper.ts', [wholeFileSlice()]],
            ]),
        });

        expect(user).toContain('the REST OF THE FILE this diff edits');
        expect(user).toContain(
            'the evidence for such a violation may well sit outside the hunk',
        );
        expect(user).toContain('anchor it on a line this PR ADDED');
        // and it must NOT carry the instruction meant for other files
        expect(user).not.toContain(
            'Never report a violation whose evidence lies in them',
        );
    });

    it('carries BOTH instructions when a shard has both kinds of slice', async () => {
        const user = await captureFileUser({
            contextSlices: new Map([
                ['src/orders/order-mapper.ts', [wholeFileSlice(), slice()]],
            ]),
        });

        expect(user).toContain('the REST OF THE FILE this diff edits');
        expect(user).toContain(
            'Never report a violation whose evidence lies in them',
        );
    });

    it('marks a slice the retrieval budget cut short', async () => {
        const user = await captureFileUser({
            contextSlices: new Map([
                ['src/orders/order-mapper.ts', [slice({ truncated: true })]],
            ]),
        });

        expect(user).toContain(
            '- repository occurrences of `formatDate` (cut short at the context budget — there may be more):',
        );
    });

    it('FILE-shard prompt is byte-identical when no slice was retrieved', async () => {
        const withNothing = await captureFileUser();
        const withEmptyMap = await captureFileUser({
            contextSlices: new Map(),
        });
        const withEmptyList = await captureFileUser({
            contextSlices: new Map([['src/orders/order-mapper.ts', []]]),
        });
        const withAnotherFilesSlices = await captureFileUser({
            contextSlices: new Map([['src/other.ts', [slice()]]]),
        });

        expect(withNothing).not.toContain('<Context>');
        expect(withEmptyMap).toBe(withNothing);
        expect(withEmptyList).toBe(withNothing);
        expect(withAnotherFilesSlices).toBe(withNothing);
    });
});

// Issue #1826, step 1: "Full file content in the file shard, not just the hunk."
//
// This is the failure the issue opens with, reproduced at the prompt level. The
// SCSS hunk adds `@use '../variables' as v;` and stops at line 7; the only
// evidence that `v` IS used sits at line 23. Judged on the hunk, "this import is
// unused" is the answer the shard has the evidence for, and removing the import
// breaks the build (#1724).
describe('#1826 step 1 — the file shard carries its file whole', () => {
    const CARD_SCSS = 'app/assets/stylesheets/components/_card.scss';
    const CARD_HUNK = [
        '@@ -1,6 +1,7 @@',
        "1  @use 'sass:color';",
        "2 +@use '../variables' as v;",
        '3  ',
        '4  .card {',
        '5    padding: 12px;',
        '6    border-radius: 4px;',
        '7    background: #fff;',
    ].join('\n');
    const CARD_FILE = [
        "@use 'sass:color';",
        "@use '../variables' as v;",
        '',
        '.card {',
        '  padding: 12px;',
        '  border-radius: 4px;',
        '  background: #fff;',
        '}',
        '',
        '.card__body {',
        '  color: v.$text-muted;',
        '  line-height: 1.5;',
        '}',
    ].join('\n');

    const captureUser = async (over: Record<string, unknown> = {}) => {
        let user = '';
        const runJudge: RunJudge = async ({ filename, user: u }) => {
            if (filename === CARD_SCSS) user = u;
            return [];
        };
        await judgeKodyRulesSharded({
            changedFiles: [file(CARD_SCSS, CARD_HUNK)],
            rules: [
                {
                    uuid: 'r1',
                    title: 'No unused imports',
                    rule: 'Remove imports that are not used in the file.',
                },
            ],
            runJudge,
            ...over,
        } as any);
        return user;
    };

    it('puts the evidence that refutes #1724 in front of the model', async () => {
        const user = await captureUser({
            fileContents: new Map([[CARD_SCSS, CARD_FILE]]),
        });

        // The line the hunk cannot reach, and the whole point of the change.
        expect(user).toContain('color: v.$text-muted;');
        expect(user).toContain(`<FileContent path="${CARD_SCSS}">`);
    });

    it('keeps the diff, and says the file is context rather than the change', async () => {
        const user = await captureUser({
            fileContents: new Map([[CARD_SCSS, CARD_FILE]]),
        });

        expect(user).toContain(`<File path="${CARD_SCSS}">`);
        expect(user).toContain("2 +@use '../variables' as v;");
        expect(user).toMatch(
            /never report a violation whose evidence lies outside the diff hunks/i,
        );
        // The file comes BEFORE the diff: the world, then the change to it.
        expect(user.indexOf('<FileContent')).toBeLessThan(
            user.indexOf(`<File path="${CARD_SCSS}">`),
        );
    });

    it('is byte-identical to before when no content is supplied', async () => {
        const withoutArg = await captureUser();
        const withEmptyMap = await captureUser({ fileContents: new Map() });
        const withBlank = await captureUser({
            fileContents: new Map([[CARD_SCSS, '   \n  \n']]),
        });

        expect(withEmptyMap).toBe(withoutArg);
        expect(withBlank).toBe(withoutArg);
        expect(withoutArg).not.toContain('<FileContent');
    });

    it('omits an over-budget file rather than sending half of it', async () => {
        // Half a file is the one slice that actively misleads: the head of a
        // file is its imports, and the usage that refutes "unused" is further
        // down. So over budget the block is dropped whole and the shard falls
        // back to exactly today's prompt.
        const huge = `${CARD_FILE}\n${'/* pad */\n'.repeat(20_000)}`;
        expect(huge.length).toBeGreaterThan(FILE_CONTENT_BUDGET_CHARS);

        const user = await captureUser({
            fileContents: new Map([[CARD_SCSS, huge]]),
        });

        expect(user).not.toContain('<FileContent');
        expect(user).toBe(await captureUser());
    });

    it('only carries content for the file its own shard is judging', async () => {
        let other = '';
        const runJudge: RunJudge = async ({ filename, user }) => {
            if (filename === 'src/other.ts') other = user;
            return [];
        };
        await judgeKodyRulesSharded({
            changedFiles: [
                file(CARD_SCSS, CARD_HUNK),
                file('src/other.ts', '1 +const a = 1;'),
            ],
            rules: [
                {
                    uuid: 'r1',
                    title: 'No unused imports',
                    rule: 'Remove unused imports.',
                },
            ],
            runJudge,
            fileContents: new Map([[CARD_SCSS, CARD_FILE]]),
        } as any);

        expect(other).not.toContain('<FileContent');
        expect(other).not.toContain('v.$text-muted');
    });
});

// ── the rule's own language scope (#1826, step 1b/1c) ───────────────────────
//
// Until now the scope a rule states in its own prose lived inside the COMPILED
// DETECTOR, which exists only for mechanical rules — 816 of 10.918 active rules
// in production (7,5%). Every other rule was sharded against every changed file
// no matter what language it named. These pin the rule-level `fileScope` doing
// that narrowing for the semantic judge, where the other 92,5% live.
describe('judgeKodyRulesSharded — rule-level fileScope', () => {
    const rubyRule = {
        uuid: 'r-ruby',
        title: 'Ruby style',
        rule: 'In Ruby, prefer keyword arguments',
        fileScope: {
            extensions: ['.rb', '.rake'],
            sourceHash: 'h',
            source: 'compiler' as const,
            inferredAt: new Date(),
        },
    };

    it('does not shard a scoped SEMANTIC rule against a file of another language', async () => {
        const { run, calls } = fakeJudge({});
        const res = await judgeKodyRulesSharded({
            changedFiles: [
                file('app/models/user.rb', '1 +def x; end'),
                file('src/app.tsx', '1 +const a = 1;'),
            ],
            rules: [rubyRule],
            runJudge: run,
        });
        // The .tsx file has no applicable rule left, so it is never a shard —
        // that is the cost saving AND the precision fix (#1831 measured 93,6%
        // of one Ruby rule's hits landing on files of another language).
        expect(res.shardsRun).toBe(1);
        expect(calls.map((c) => c.filename)).toEqual(['app/models/user.rb']);
    });

    it('still shards every file for a rule that declares no scope', async () => {
        const { run } = fakeJudge({});
        const res = await judgeKodyRulesSharded({
            changedFiles: [
                file('app/models/user.rb', '1 +x'),
                file('src/app.tsx', '1 +y'),
            ],
            rules: [{ uuid: 'r1', title: 't', rule: 'no hardcoded secrets' }],
            runJudge: run,
        });
        // Language-agnostic rules must not be silently narrowed.
        expect(res.shardsRun).toBe(2);
    });

    it('abstains on an extensionless file rather than dropping the rule there', async () => {
        const { run, calls } = fakeJudge({});
        await judgeKodyRulesSharded({
            changedFiles: [file('Rakefile', '1 +task :x')],
            rules: [rubyRule],
            runJudge: run,
        });
        expect(calls.map((c) => c.filename)).toEqual(['Rakefile']);
    });

    it("the author's own path glob still outranks the inferred scope", async () => {
        // `path` is stated by a human; `fileScope` is inferred. When the glob
        // excludes a file, the file is out regardless of the scope agreeing.
        const { run, calls } = fakeJudge({});
        await judgeKodyRulesSharded({
            changedFiles: [
                file('app/models/user.rb', '1 +x'),
                file('lib/legacy.rb', '1 +y'),
            ],
            rules: [{ ...rubyRule, path: 'app/**' }],
            runJudge: run,
        });
        expect(calls.map((c) => c.filename)).toEqual(['app/models/user.rb']);
    });

    it('reports the rules this PR never judged instead of dropping them in silence', async () => {
        // Every narrowing clause makes a rule cheaper by making it INVISIBLE.
        // When the narrowing is wrong, the customer sees no comment and no
        // error and reads it as agreement — so the loss has to be logged.
        const { run } = fakeJudge({});
        const warns: any[] = [];
        await judgeKodyRulesSharded({
            changedFiles: [file('src/app.tsx', '1 +const a = 1;')],
            rules: [rubyRule],
            runJudge: run,
            logger: { warn: (e: any) => warns.push(e) } as any,
        });
        const entry = warns.find((w) =>
            String(w.message).includes('matched no changed file'),
        );
        expect(entry).toBeDefined();
        expect(entry.context).toBe('kody-rules-sharded');
        expect(entry.metadata.rules[0]).toMatchObject({
            uuid: 'r-ruby',
            extensions: ['.rb', '.rake'],
        });
    });

    it('says nothing when every rule was judged somewhere', async () => {
        const { run } = fakeJudge({});
        const warns: any[] = [];
        await judgeKodyRulesSharded({
            changedFiles: [file('app/models/user.rb', '1 +x')],
            rules: [rubyRule],
            runJudge: run,
            logger: { warn: (e: any) => warns.push(e) } as any,
        });
        expect(
            warns.filter((w) =>
                String(w.message).includes('matched no changed file'),
            ),
        ).toHaveLength(0);
    });
});

// A model that has judged a line compliant sometimes still returns an entry
// for it — "No violation: this line does not use `any`" — with the line
// copied into improvedCode unchanged. Published, that is a comment telling the
// author there is nothing to fix. Measured on the kody-rules github-cases eval
// (gpt-5.4-mini): most false alarms on clean files had this shape, and no
// finding on a real violation did. Null improvedCode stays allowed: the prompt
// asks for null when the fix is not a replacement of those lines.
describe('judgeKodyRulesSharded — findings that propose no change', () => {
    const rules = [
        { uuid: 'r1', title: 'no any', rule: 'no any', path: '**/*.ts' },
    ];
    const judgeReturning =
        (raw: Partial<RawShardViolation>): RunJudge =>
        async () => [
            {
                ruleId: 1,
                relevantLinesStart: 3,
                suggestionContent: 'x',
                oneSentenceSummary: 's',
                ...raw,
            } as RawShardViolation,
        ];

    it('drops a finding whose improvedCode is the existing code unchanged', async () => {
        const res = await judgeKodyRulesSharded({
            changedFiles: [
                file('src/a.ts', "3 +import type { X } from './x';"),
            ],
            rules,
            runJudge: judgeReturning({
                suggestionContent: 'No violation: this is a type-only import.',
                existingCode: "import type { X } from './x';",
                improvedCode: "import type { X } from './x';",
            }),
        });
        expect(res.violations).toEqual([]);
    });

    // A formatting rule's fix changes only whitespace (indentation, trailing
    // spaces): that is a real change, not a repeat. The copies the model emits
    // for compliant lines are byte-identical, so nothing is normalized.
    it('keeps a finding whose fix changes only whitespace', async () => {
        const res = await judgeKodyRulesSharded({
            changedFiles: [file('src/a.ts', '3 +\tconst a = f(x);  ')],
            rules,
            runJudge: judgeReturning({
                existingCode: '\tconst a = f(x);  ',
                improvedCode: '    const a = f(x);',
            }),
        });
        expect(res.violations).toHaveLength(1);
    });

    it('keeps a finding that rewrites the code', async () => {
        const res = await judgeKodyRulesSharded({
            changedFiles: [file('src/a.ts', '3 +const x: any = 1;')],
            rules,
            runJudge: judgeReturning({
                existingCode: 'const x: any = 1;',
                improvedCode: 'const x: number = 1;',
            }),
        });
        expect(res.violations).toHaveLength(1);
    });

    it('keeps a finding with no replacement to offer', async () => {
        const res = await judgeKodyRulesSharded({
            changedFiles: [file('src/a.ts', '3 +function huge() {')],
            rules,
            runJudge: judgeReturning({
                existingCode: 'function huge() {',
                improvedCode: null,
            }),
        });
        expect(res.violations).toHaveLength(1);
    });
});

// The shard prompt says unchanged context lines are never flagged, yet models
// flag them — pre-existing code the PR did not touch. A change can also CREATE
// a violation on a line it did not touch (the last call to a function removed,
// so its import is now unused), and that finding cites only the unchanged line.
// The two cannot be told apart yet, so the shard keeps these findings and logs
// what it would drop, with the finding text, until production says which kind
// they are.
describe('judgeKodyRulesSharded — findings on lines the PR did not add (shadow)', () => {
    // The diff exactly as production builds it: the number right-aligned to six
    // columns, which an unpadded fixture never exercised.
    const productionPatch = convertToUnifiedDiffWithLineNumbers(
        [
            '@@ -25,2 +25,3 @@',
            ' const a = 1;',
            ' async load(raw: any[]) {',
            '+  const b = 2;',
        ].join('\n'),
        { filename: 'src/a.ts' },
    );
    // The dataset form the kody-rules eval feeds.
    const datasetPatch = [
        '25  const a = 1;',
        '26  async load(raw: any[]) {',
        '27 +  const b = 2;',
    ].join('\n');

    const judgeAt =
        (line: number, end?: number): RunJudge =>
        async () => [
            {
                ruleId: 1,
                relevantLinesStart: line,
                relevantLinesEnd: end ?? line,
                suggestionContent: 'the import is unused now',
                oneSentenceSummary: 'unused import',
            } as RawShardViolation,
        ];
    const diffOnlyRule = {
        uuid: 'r1',
        title: 'no any',
        rule: 'no any',
        path: '**/*.ts',
    };
    const run = async (
        patch: string,
        runJudge: RunJudge,
        rule: any = diffOnlyRule,
    ) => {
        const warn = jest.fn();
        const res = await judgeKodyRulesSharded({
            changedFiles: [file('src/a.ts', patch)],
            rules: [rule],
            runJudge,
            logger: { warn },
        });
        const shadow = warn.mock.calls
            .map(([entry]) => entry)
            .filter((e) => /shadow/.test(e.message));
        return { res, shadow };
    };

    it('the production diff really carries padded line numbers', () => {
        expect(productionPatch.split('\n')).toContain('    27 +  const b = 2;');
    });

    it.each([
        ['production', productionPatch],
        ['dataset', datasetPatch],
    ])(
        'keeps a finding that cites only unchanged lines, and logs it (%s diff)',
        async (_name, patch) => {
            const { res, shadow } = await run(patch, judgeAt(26));
            expect(res.violations).toHaveLength(1);
            expect(shadow).toHaveLength(1);
            expect(shadow[0].metadata.findings).toEqual([
                expect.objectContaining({
                    ruleUuid: 'r1',
                    linesStart: 26,
                    linesEnd: 26,
                    summary: 'unused import',
                    text: 'the import is unused now',
                }),
            ]);
        },
    );

    it('does not log a finding on an added line', async () => {
        const { res, shadow } = await run(productionPatch, judgeAt(27));
        expect(res.violations).toHaveLength(1);
        expect(shadow).toEqual([]);
    });

    it('does not log a finding whose range reaches an added line', async () => {
        const { res, shadow } = await run(productionPatch, judgeAt(25, 27));
        expect(res.violations).toHaveLength(1);
        expect(shadow).toEqual([]);
    });

    it('does not log a context-line finding of a rule that needs more than the diff', async () => {
        const { res, shadow } = await run(productionPatch, judgeAt(26), {
            ...diffOnlyRule,
            contextNeed: { need: 'full-file' },
        });
        expect(res.violations).toHaveLength(1);
        expect(shadow).toEqual([]);
    });

    it('does not log a finding without lines', async () => {
        const { res, shadow } = await run(productionPatch, async () => [
            {
                ruleId: 1,
                suggestionContent: 'x',
                oneSentenceSummary: 's',
            } as RawShardViolation,
        ]);
        expect(res.violations).toHaveLength(1);
        expect(shadow).toEqual([]);
    });

    it.each([
        ['a range far beyond the file', 999_999_999],
        ['a range the JSON made infinite', Number.POSITIVE_INFINITY],
        ['the largest safe integer', Number.MAX_SAFE_INTEGER],
    ])('is bounded by the added lines, not by %s', async (_what, end) => {
        // Starts after the last added line (27), so no line of the range is an
        // added one and a walk over the range would run to its end.
        const started = Date.now();
        const { res, shadow } = await run(productionPatch, judgeAt(28, end));
        expect(res.violations).toHaveLength(1);
        expect(shadow).toHaveLength(1);
        expect(Date.now() - started).toBeLessThan(1000);
    });
});
