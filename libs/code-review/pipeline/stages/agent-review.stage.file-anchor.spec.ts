import { frozenContext } from '../../../../test/fixtures/frozen-pipeline-context';
import { AgentReviewStage, snapLinesToDiff } from './agent-review.stage';
import { CodeReviewPipelineContext } from '../context/code-review-pipeline.context';
import { resolveAgentPrompt } from '@libs/common/utils/codeManagement/suggestion-comment-blocks';
import { LLM } from '@libs/llm/llm';
import { hasManagedModelKey } from '@libs/llm/managed-slot';
import { GithubService } from '@libs/platform/infrastructure/adapters/services/github/github.service';
import githubRenameAndModeOnly from '@libs/platform/infrastructure/adapters/services/github/__fixtures__/pr-files-rename-and-mode-only.json';

jest.mock(
    '@libs/code-review/infrastructure/agents/engine/classify-severity',
    () => ({ classifySeverity: jest.fn().mockResolvedValue(new Map()) }),
);
jest.mock(
    '@libs/code-review/infrastructure/agents/engine/format-suggestion-content',
    () => ({ formatSuggestionContent: jest.fn().mockResolvedValue(new Map()) }),
);
jest.mock('@libs/llm/managed-slot', () => {
    const actual = jest.requireActual('@libs/llm/managed-slot');
    return { ...actual, hasManagedModelKey: jest.fn(() => false) };
});

/**
 * #1826 P3 — a finding that does not fit on a line is delivered as a PR comment.
 *
 * `snapLinesToDiff` returns null for a finding whose cited lines overlap no
 * changed hunk, and the caller drops it. That is right for almost everything,
 * and wrong for the one case a rule has declared in advance: a rule that said
 * it needs context beyond the diff is the only thing in the pipeline entitled
 * to point outside it. Derived from spec.md:
 *   KRC-32  a context-needing rule's out-of-hunk finding is marked file-anchored
 *   KRC-19  a file-anchored finding becomes a PR-level comment citing file:line
 *   KRC-20  a file-anchored finding naming a file outside the PR is discarded
 *   KRC-33  a diff-only rule's out-of-hunk finding is still discarded
 */

const CONTEXT_RULE = 'rule-needs-context';
const DIFF_ONLY_RULE = 'rule-diff-only';

// One hunk covering lines 10-12 of the new file. Anything cited outside that
// range overlaps no hunk.
const PATCH = ['@@ -10,2 +10,3 @@', ' const a = 1;', '+const b = 2;'].join(
    '\n',
);

const ruleFinding = (over: Record<string, unknown> = {}) => ({
    relevantFile: 'src/user.ts',
    relevantLinesStart: 120,
    relevantLinesEnd: 180,
    label: 'kody_rules',
    severity: 'high',
    oneSentenceSummary: 'this function is far too long',
    suggestionContent: 'this function is far too long',
    improvedCode: '',
    brokenKodyRulesIds: [CONTEXT_RULE],
    ...over,
});

const makeStage = () => {
    const reviewOrchestrator = { execute: jest.fn() };
    const stage = new AgentReviewStage(
        {
            findLatestStageLog: jest.fn(),
            updateCodeReview: jest.fn(),
            updateStageLog: jest.fn(),
        } as any,
        { findForConnection: jest.fn().mockResolvedValue(null) } as any,
        reviewOrchestrator as any,
        {
            runLLMInSpan: jest.fn(async ({ runFn }: any) => runFn?.()),
        } as any,
        {
            generateContext: jest.fn(),
            generateContextLegacy: jest.fn(),
        } as any,
        { isEnabled: jest.fn().mockResolvedValue(false) } as any,
        { getReleaseTrack: jest.fn().mockResolvedValue('stable') } as any,
        {
            getRepositories: jest.fn().mockResolvedValue([]),
            getCloneParams: jest.fn().mockResolvedValue(null),
        } as any,
    );
    return { stage, reviewOrchestrator };
};

const makeContext = (over: Record<string, unknown> = {}) =>
    frozenContext({
        organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
        repository: { id: 'repo-1', name: 'repo-1' },
        pullRequest: { number: 7 },
        platformType: 'GITHUB',
        changedFiles: [{ filename: 'src/user.ts', patch: PATCH }],
        codeReviewConfig: {
            reviewOptions: {},
            resolvedModelSlot: { provider: 'openai', model: 'gpt-4o-mini' },
            kodyRules: [
                {
                    uuid: CONTEXT_RULE,
                    title: 'functions stay under 50 lines',
                    rule: 'A function must not exceed 50 lines.',
                    severity: 'high',
                    contextNeed: {
                        need: 'enclosing-scope',
                        sourceHash: 'h',
                        source: 'compiler',
                        inferredAt: new Date(0),
                    },
                },
                {
                    uuid: DIFF_ONLY_RULE,
                    title: 'no console.log',
                    rule: 'Do not use console.log.',
                    severity: 'high',
                    contextNeed: {
                        need: 'diff-only',
                        sourceHash: 'h',
                        source: 'compiler',
                        inferredAt: new Date(0),
                    },
                },
            ],
        },
        validSuggestions: [],
        discardedSuggestions: [],
        errors: [],
        ...over,
    }) as any as CodeReviewPipelineContext;

const run = async (
    suggestions: any[],
    ctxOver: Record<string, unknown> = {},
) => {
    const { stage, reviewOrchestrator } = makeStage();
    reviewOrchestrator.execute.mockResolvedValue({
        suggestions,
        agentResults: [],
        failures: [],
        incomplete: [],
        warnings: [],
    });
    return (stage as any).executeStage(makeContext(ctxOver)) as Promise<any>;
};

/** A files API response mapped by the real GitHub adapter. */
const githubFilesOf = async (files: unknown[]): Promise<any[]> => {
    const github = new GithubService(
        {} as any,
        {} as any,
        {} as any,
        { getFromCache: jest.fn(), addToCache: jest.fn() } as any,
        { get: () => undefined } as any,
    );
    jest.spyOn(github as any, 'getGithubAuthDetails').mockResolvedValue({
        org: 'acme',
    });
    jest.spyOn(github as any, 'instanceOctokit').mockResolvedValue({
        rest: { pulls: { listFiles: jest.fn() } },
        paginate: jest.fn().mockResolvedValue(files),
    });
    return github.getFilesByPullRequestId({
        organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
        repository: { id: 'repo-1', name: 'repo-1' },
        prNumber: 7,
    });
};

const inlineSuggestionsOf = (result: any): any[] =>
    (result.fileAnalysisResults ?? []).flatMap(
        (f: any) => f.validSuggestionsToAnalyze ?? [],
    );

// The Kody rule link is built on API_USER_INVITE_BASE_URL; the expected
// comments use the relative link, so a developer's .env must not leak in.
const inviteBaseUrl = process.env.API_USER_INVITE_BASE_URL;
beforeAll(() => {
    delete process.env.API_USER_INVITE_BASE_URL;
});
afterAll(() => {
    if (inviteBaseUrl === undefined) {
        delete process.env.API_USER_INVITE_BASE_URL;
    } else {
        process.env.API_USER_INVITE_BASE_URL = inviteBaseUrl;
    }
});

let runSpy: jest.SpyInstance;
beforeEach(() => {
    runSpy = jest
        .spyOn(LLM, 'run')
        .mockResolvedValue({ groups: [], unique: [0, 1, 2, 3] } as any);
});
afterEach(() => {
    runSpy?.mockRestore();
    jest.clearAllMocks();
    (hasManagedModelKey as jest.Mock).mockReturnValue(false);
});

describe('#1826 — a whole-file finding is delivered as a PR comment', () => {
    // CreateFileCommentsStage posts every entry of `validSuggestions` as a line
    // comment. A PR-level finding left there was posted twice: once PR-level,
    // once inline at out-of-hunk lines (GitHub: "line could not be resolved")
    // or with no path at all ("path, line weren't supplied").
    it('does not leave a PR-level finding in validSuggestions for the inline stage', async () => {
        const result = await run([
            ruleFinding(),
            ruleFinding({ relevantFile: undefined, relevantLinesStart: 120 }),
        ]);

        expect(result.validSuggestionsByPR.length).toBeGreaterThan(0);
        expect(result.validSuggestions ?? []).toEqual([]);
    });

    it('delivers it as one PR-level comment citing file:line (KRC-19)', async () => {
        const result = await run([ruleFinding()]);

        expect(result.validSuggestionsByPR).toHaveLength(1);
        expect(result.validSuggestionsByPR[0].suggestionContent).toContain(
            '`src/user.ts:120`',
        );
        expect(result.validSuggestionsByPR[0].fullExplanation).toContain(
            '`src/user.ts:120`',
        );
        expect(resolveAgentPrompt(result.validSuggestionsByPR[0])).toContain(
            '`src/user.ts:120`',
        );
        expect(result.validSuggestionsByPR[0].suggestionContent).toContain(
            'this function is far too long',
        );
        // and NOT as an inline comment
        expect(inlineSuggestionsOf(result)).toEqual([]);
    });

    it('still discards an out-of-hunk finding from a diff-only rule (KRC-33)', async () => {
        const result = await run([
            ruleFinding({ brokenKodyRulesIds: [DIFF_ONLY_RULE] }),
        ]);

        expect(result.validSuggestionsByPR ?? []).toEqual([]);
        expect(result.validSuggestions ?? []).toEqual([]);
        expect(
            (result.discardedSuggestions ?? []).some(
                (s: any) => s.brokenKodyRulesIds?.[0] === DIFF_ONLY_RULE,
            ),
        ).toBe(true);
    });

    it('still discards an out-of-hunk finding from a rule with no declared need', async () => {
        const result = await run([
            ruleFinding({ brokenKodyRulesIds: ['rule-never-inferred'] }),
        ]);

        expect(result.validSuggestionsByPR ?? []).toEqual([]);
        expect(result.validSuggestions ?? []).toEqual([]);
    });

    it('discards a file-anchored finding naming a file outside the PR (KRC-20)', async () => {
        const result = await run([
            ruleFinding({ relevantFile: 'src/not-in-this-pr.ts' }),
        ]);

        expect(result.validSuggestionsByPR ?? []).toEqual([]);
        expect(
            (result.discardedSuggestions ?? []).some(
                (s: any) => s.relevantFile === 'src/not-in-this-pr.ts',
            ),
        ).toBe(true);
    });

    it('leaves an in-hunk finding from the same rule inline, exactly as before', async () => {
        const result = await run([
            // the single hunk covers new-file lines 10-11
            ruleFinding({ relevantLinesStart: 10, relevantLinesEnd: 11 }),
        ]);

        expect(result.validSuggestionsByPR ?? []).toEqual([]);
        const inline = (result.validSuggestions ?? [])[0];
        expect(inline).toBeDefined();
        expect(inline.fileAnchored).toBeUndefined();
        expect(inline.relevantLinesStart).toBe(10);
        expect(inline.relevantLinesEnd).toBe(11);
    });

    it('leaves a non-kody-rules out-of-hunk finding discarded, exactly as before', async () => {
        const result = await run([
            ruleFinding({ label: 'bug', brokenKodyRulesIds: [CONTEXT_RULE] }),
        ]);

        expect(result.validSuggestionsByPR ?? []).toEqual([]);
        expect(result.validSuggestions ?? []).toEqual([]);
    });
});

/**
 * A kody_rules finding with a line but no file used to fall through to
 * file-level grouping keyed on the empty string, which never matches a
 * real changed file and silently discarded the finding as
 * DISCARDED_BY_CODE_DIFF. `isPrLevelSuggestion` originally required BOTH
 * fields missing (`&&`); a missing file alone already means the finding
 * cannot be anchored to a diff position, so it must route to
 * validSuggestionsByPR instead.
 */
describe('a kody_rules finding with a line but no file goes PR-level, not discarded', () => {
    it('is delivered as a PR-level comment instead of DISCARDED_BY_CODE_DIFF', async () => {
        const result = await run([
            ruleFinding({ relevantFile: undefined, relevantLinesStart: 120 }),
        ]);

        expect(result.validSuggestionsByPR).toHaveLength(1);
        expect(
            (result.discardedSuggestions ?? []).some(
                (s: any) => s.brokenKodyRulesIds?.[0] === CONTEXT_RULE,
            ),
        ).toBe(false);
    });

    // Kody's own review on this PR caught this: checking relevantLinesStart
    // too (not just relevantFile) let a finding naming an out-of-PR file
    // with no line citation bypass the changedFiles discard guard (KRC-20)
    // and leak out as an unanchored PR-level comment.
    it('still discards a finding naming a file outside the PR even with no line citation', async () => {
        const result = await run([
            ruleFinding({
                relevantFile: 'src/not-in-this-pr.ts',
                relevantLinesStart: undefined,
                relevantLinesEnd: undefined,
            }),
        ]);

        expect(result.validSuggestionsByPR ?? []).toEqual([]);
        expect(
            (result.discardedSuggestions ?? []).some(
                (s: any) => s.relevantFile === 'src/not-in-this-pr.ts',
            ),
        ).toBe(true);
    });

    // Kody's review on this PR's second commit caught this too: a
    // relevantFile that IS in the PR but whose patch has no valid diff
    // ranges (extractValidDiffLines returns []) makes snapLinesToDiff
    // return the finding unchanged (agent-review.stage.ts:178) — the line
    // stays missing. Falling into the file-level branch then produced a
    // broken inline comment (calculateCommentStartLine returns undefined
    // for a missing relevantLinesStart, and create-file-comments.stage.ts
    // posts it anyway with start_line/line both undefined).
    it('routes a finding naming an in-PR file with an unparseable patch to PR-level instead of a line-less inline comment', async () => {
        const result = await run(
            [
                ruleFinding({
                    relevantFile: 'src/empty-patch.ts',
                    relevantLinesStart: undefined,
                    relevantLinesEnd: undefined,
                    brokenKodyRulesIds: ['rule-unrelated'],
                }),
            ],
            {
                changedFiles: [
                    { filename: 'src/user.ts', patch: PATCH },
                    { filename: 'src/empty-patch.ts', patch: '' },
                ],
            },
        );

        expect(result.validSuggestionsByPR).toHaveLength(1);
        // No line: cite the file alone, not a fabricated `:1` that need not
        // exist in this file's diff (Kody's own review on this PR's third
        // commit caught the earlier `?? 1` version doing exactly that).
        expect(result.validSuggestionsByPR[0].suggestionContent).toContain(
            '`src/empty-patch.ts`',
        );
        expect(result.validSuggestionsByPR[0].suggestionContent).not.toContain(
            'src/empty-patch.ts:',
        );
        expect(resolveAgentPrompt(result.validSuggestionsByPR[0])).toContain(
            '`src/empty-patch.ts`',
        );
        expect(result.validSuggestionsByPR[0].fullExplanation).not.toContain(
            'src/empty-patch.ts:',
        );
        const emptyPatchFile = (result.fileAnalysisResults ?? []).find(
            (f: any) => f.file?.filename === 'src/empty-patch.ts',
        );
        expect(emptyPatchFile?.validSuggestionsToAnalyze ?? []).toEqual([]);
    });

    // `??` only catches null/undefined, not 0 — a bare `relevantLinesStart
    // ?? 1` would have let `0` slip through as a fabricated `:0` anchor. The
    // fix instead branches on the same falsy check (`!relevantLinesStart`)
    // isPrLevelSuggestion already uses, so 0 is treated as "no real line"
    // too. relevantFile must resolve to a file with no valid diff ranges —
    // otherwise snapLinesToDiff's own `!start` check (0 is falsy) would
    // overwrite the 0 with a real snapped line before this code ever runs.
    it('treats relevantLinesStart 0 as no real line, not a fabricated `:0` anchor', async () => {
        const result = await run(
            [
                ruleFinding({
                    relevantFile: 'src/empty-patch.ts',
                    relevantLinesStart: 0,
                    relevantLinesEnd: 0,
                    brokenKodyRulesIds: ['rule-unrelated'],
                }),
            ],
            {
                changedFiles: [
                    { filename: 'src/user.ts', patch: PATCH },
                    { filename: 'src/empty-patch.ts', patch: '' },
                ],
            },
        );

        expect(result.validSuggestionsByPR).toHaveLength(1);
        expect(result.validSuggestionsByPR[0].suggestionContent).toContain(
            '`src/empty-patch.ts`',
        );
        expect(result.validSuggestionsByPR[0].suggestionContent).not.toMatch(
            /:0/,
        );
    });

    // #2420: the file IS in the PR and has a real patch, but the rule cited no
    // line (a rule about the PR itself, such as the title). The anchor pass
    // used to fill in the file's first hunk, so the PR-level routing below saw
    // a line and posted the finding inline on an unrelated changed line.
    it('keeps a line-less finding on a file with a real patch at PR level instead of snapping it to the first hunk', async () => {
        const result = await run([
            ruleFinding({
                relevantLinesStart: undefined,
                relevantLinesEnd: undefined,
                brokenKodyRulesIds: ['rule-about-the-pr'],
                oneSentenceSummary:
                    'PR title does not follow the required scope pattern',
            }),
        ]);

        expect(result.validSuggestionsByPR).toHaveLength(1);
        expect(inlineSuggestionsOf(result)).toEqual([]);
        expect(result.validSuggestionsByPR[0].suggestionContent).toContain(
            '`src/user.ts`',
        );
        // The snap would have cited the first hunk (line 10); no line was given.
        expect(result.validSuggestionsByPR[0].suggestionContent).not.toMatch(
            /src\/user\.ts:/,
        );
        // QA M14 on #2420: the posted text is cited and formatted, so the
        // claim the next round's repeat check compares is kept as it was.
        expect(result.validSuggestionsByPR[0].repeatClaim).toBe(
            'this function is far too long',
        );
    });

    // QA retest on #2420: a PR-scope rule finding (no file) was stored with
    // only its linked text, so with the repeat model failing the next push
    // could not tell it was the same claim and posted it again.
    it('keeps the claim of a PR-scope rule finding that names no file', async () => {
        const result = await run([
            ruleFinding({
                relevantFile: undefined,
                relevantLinesStart: undefined,
                relevantLinesEnd: undefined,
                brokenKodyRulesIds: ['rule-about-the-pr'],
                suggestionContent: 'The PR title must start with [qa2420].',
            }),
        ]);

        expect(result.validSuggestionsByPR).toHaveLength(1);
        expect(result.validSuggestionsByPR[0].repeatClaim).toBe(
            'The PR title must start with [qa2420].',
        );
    });

    // The input that made the first revision's `!isFileAnchored` exemption
    // wrong: a rule that declared it needs enclosing scope, citing no line at
    // all, on a file with a real patch. Snapping filled in the first hunk, so
    // the finding posted inline on a line it never cited.
    it('routes a line-less finding from a context-needing rule to PR level, not to the first hunk', async () => {
        const result = await run([
            ruleFinding({
                relevantFile: 'src/user.ts',
                relevantLinesStart: undefined,
                relevantLinesEnd: undefined,
                brokenKodyRulesIds: [CONTEXT_RULE],
            }),
        ]);

        expect(result.validSuggestionsByPR).toHaveLength(1);
        expect(inlineSuggestionsOf(result)).toEqual([]);
        expect(result.validSuggestionsByPR[0].suggestionContent).toContain(
            '`src/user.ts`',
        );
        expect(result.validSuggestionsByPR[0].suggestionContent).not.toMatch(
            /src\/user\.ts:/,
        );
    });
});

/**
 * GitHub withholds a file's patch past a size limit and then rejects any line
 * comment on it with 422 "diff is too large". The dependency scan reads such a
 * lockfile from a hunk it recovered, so its advisories have to be delivered at
 * PR level or they never reach the PR.
 */
describe('a finding on a file whose diff the host withheld', () => {
    const LOCKFILE = 'web/package-lock.json';
    const advisory = {
        tool: 'dependencies',
        ruleId: 'osv/GHSA-35jh-r3h4-6jhm',
        path: LOCKFILE,
        startLine: 11,
        endLine: 11,
        severity: 'error',
        message: 'lodash 4.17.20 is vulnerable',
        subject: 'lodash@4.17.20',
    };

    it.each([
        ['an ignored file', { ignoredFileChanges: [{ filename: LOCKFILE }] }],
        [
            'a reviewed file',
            {
                changedFiles: [
                    { filename: 'src/user.ts', patch: PATCH },
                    { filename: LOCKFILE },
                ],
            },
        ],
    ])(
        'is delivered as a PR-level comment citing file:line (%s)',
        async (_, files) => {
            const result = await run([], {
                ...files,
                analyzerFindings: [advisory],
            });

            expect(result.validSuggestionsByPR).toHaveLength(1);
            expect(result.validSuggestionsByPR[0].suggestionContent).toContain(
                `\`${LOCKFILE}:11\``,
            );
            expect(result.validSuggestionsByPR[0].suggestionContent).toContain(
                'lodash@4.17.20',
            );
            expect(inlineSuggestionsOf(result)).toEqual([]);
            expect(result.validSuggestions ?? []).toEqual([]);
        },
    );

    // The PR-level comment shows the title as its heading; repeating it as
    // the body's opening sentence read as a stutter.
    it('does not repeat the title in the body', async () => {
        const result = await run([], {
            ignoredFileChanges: [{ filename: LOCKFILE }],
            analyzerFindings: [advisory],
        });
        const [comment] = result.validSuggestionsByPR;

        expect(comment.oneSentenceSummary).toBeTruthy();
        for (const text of [
            comment.suggestionContent,
            comment.fullExplanation,
        ]) {
            expect(text).not.toContain(comment.oneSentenceSummary);
            expect(text.startsWith(`\`${LOCKFILE}:11\`\n\n- `)).toBe(true);
        }
    });

    it('stays inline when the host sent the file with its diff', async () => {
        const result = await run([], {
            ignoredFileChanges: [
                {
                    filename: LOCKFILE,
                    patch: '@@ -10,0 +11,1 @@\n+"lodash": "4.17.20"',
                },
            ],
            analyzerFindings: [advisory],
        });

        expect(result.validSuggestionsByPR ?? []).toEqual([]);
        for (const inline of [
            result.validSuggestions ?? [],
            inlineSuggestionsOf(result),
        ]) {
            expect(inline).toHaveLength(1);
            expect(inline[0]).toMatchObject({
                relevantFile: LOCKFILE,
                relevantLinesStart: 11,
            });
        }
    });
});

/**
 * #2671 — a file moved without a content change has no hunks.
 *
 * GitHub reports a 100% similarity rename with no `patch` at all, so every
 * inline attempt is rejected with 422 ("could not be resolved"). The finding
 * was lost: the retry ladder collapsed it to a single line, that failed too,
 * and the fallback suggestion replaced it. It has to be delivered where it can
 * land, citing the file and the line it talks about — and only that shape may
 * move, so the routing guards are asserted in the same case.
 */
describe('a finding on a file with no hunks (a pure rename)', () => {
    const RENAMED = 'src/instrumentation-client.ts';
    const renamedWithPatch = 'src/renamed-and-edited.ts';

    const findingOn = (file: string, lines: [number, number]) => ({
        relevantFile: file,
        relevantLinesStart: lines[0],
        relevantLinesEnd: lines[1],
        label: 'general',
        severity: 'medium',
        oneSentenceSummary: 'the client instrumentation leaks the session id',
        suggestionContent:
            'the client instrumentation leaks the session id into every event',
        improvedCode: '',
    });

    it('is delivered PR-level, citing file:line, and nothing else moves', async () => {
        const result = await run(
            [
                // No hunk at all: this is the finding that used to be lost.
                findingOn(RENAMED, [19, 30]),
                // A rename that DID change content keeps its inline anchor.
                findingOn(renamedWithPatch, [11, 12]),
                // Naming a file the PR does not touch: still discarded, never
                // promoted to an unanchored PR comment.
                findingOn('src/elsewhere.ts', [11, 12]),
            ],
            {
                changedFiles: [
                    { filename: 'src/user.ts', patch: PATCH },
                    // Exactly what the files API returns for a pure rename.
                    {
                        filename: RENAMED,
                        previous_filename: 'src/instrumentation.ts',
                        status: 'renamed',
                    },
                    {
                        filename: renamedWithPatch,
                        previous_filename: 'src/renamed.ts',
                        status: 'renamed',
                        patch: PATCH,
                    },
                ],
            },
        );

        expect(result.validSuggestionsByPR).toHaveLength(1);
        expect(result.validSuggestionsByPR[0].suggestionContent).toContain(
            `\`${RENAMED}:19\``,
        );

        const inline = inlineSuggestionsOf(result);
        expect(inline.map((s: any) => s.relevantFile)).toEqual([
            renamedWithPatch,
        ]);
        expect(
            inline.some((s: any) => s.relevantFile === 'src/elsewhere.ts'),
        ).toBe(false);
        // Same check on the list CreateFileCommentsStage posts from: the
        // out-of-PR finding must not survive in either list, and the no-hunk
        // one must not either (it is delivered PR-level only).
        expect(
            (result.validSuggestions ?? []).map((s: any) => s.relevantFile),
        ).toEqual([renamedWithPatch]);
    });

    // A copy of an unchanged file has no hunks for the same reason.
    it('also covers a file the PR copied unchanged', async () => {
        const result = await run([findingOn(RENAMED, [19, 30])], {
            changedFiles: [{ filename: RENAMED, status: 'copied' }],
        });

        expect(result.validSuggestionsByPR).toHaveLength(1);
        expect(inlineSuggestionsOf(result)).toEqual([]);
    });

    // A patch can be present and still hold no hunk. GitLab sends a binary
    // rename's diff as the bare "Binary files ... differ" line, and a change
    // of mode alone comes with an empty patch (GitLab `modified`). GitHub's
    // `changed` status has no patch either. None has a line a comment can
    // sit on.
    it.each([
        [
            'a GitLab binary rename',
            {
                filename: 'assets/logo-new.png',
                status: 'renamed',
                patch: 'Binary files a/assets/logo.png and b/assets/logo-new.png differ\n',
            },
        ],
        [
            'a GitHub `changed` file',
            { filename: 'bin/deploy.sh', status: 'changed' },
        ],
        [
            'a GitLab mode-only change',
            { filename: 'bin/deploy.sh', status: 'modified', patch: '' },
        ],
    ])('is delivered PR-level for %s', async (_, file) => {
        const result = await run([findingOn(file.filename, [3, 3])], {
            changedFiles: [{ filename: 'src/user.ts', patch: PATCH }, file],
        });

        expect(result.validSuggestionsByPR).toHaveLength(1);
        expect(result.validSuggestionsByPR[0].suggestionContent).toContain(
            `\`${file.filename}:3\``,
        );
        expect(inlineSuggestionsOf(result)).toEqual([]);
        expect(result.validSuggestions ?? []).toEqual([]);
    });

    // QA round 3 on #2671: the files API sends a mode-only change as
    // `modified` with no patch and 0 changes, not `changed`. This is the
    // response GitHub returned for the QA PR, mapped by the real adapter.
    it('is delivered PR-level for the files GitHub sends with a mode-only change', async () => {
        const changedFiles = await githubFilesOf(githubRenameAndModeOnly);
        const MODE_ONLY = 'qa2671/deploy-kiosk.sh';
        const result = await run(
            [
                {
                    ...findingOn(MODE_ONLY, [1, 1]),
                    label: 'kody_rules',
                    brokenKodyRulesIds: [DIFF_ONLY_RULE],
                },
                { ...findingOn(MODE_ONLY, [3, 4]), label: 'bug' },
            ],
            { changedFiles },
        );

        const text =
            'the client instrumentation leaks the session id into every event';
        expect(
            (result.validSuggestionsByPR ?? [])
                .map((s: any) => s.suggestionContent)
                .sort(),
        ).toEqual([
            `\`${MODE_ONLY}:1\` — ${text}\n\nKody rule violation: [no console\\.log](/settings/code-review/global/kody-rules/${DIFF_ONLY_RULE}?teamId=team-1)`,
            `\`${MODE_ONLY}:3\` — ${text}`,
        ]);
        expect(inlineSuggestionsOf(result)).toEqual([]);
        expect(result.validSuggestions ?? []).toEqual([]);
    });

    // A model that has no line for a finding may write a negative one (-1 is
    // a common "none"). Citing `file:-1` points at nothing; cite the file.
    it.each([-1, -3])('cites only the file for line %i', async (line) => {
        const result = await run([findingOn(RENAMED, [line, line])], {
            changedFiles: [{ filename: RENAMED, status: 'renamed' }],
        });

        const cited = `\`${RENAMED}\` — the client instrumentation leaks the session id into every event`;
        expect(result.validSuggestionsByPR).toHaveLength(1);
        expect(result.validSuggestionsByPR[0]).toMatchObject({
            suggestionContent: cited,
            fullExplanation: cited,
        });
    });

    // A diff GitHub withheld for size has no patch either, but it counts
    // its changed lines: it is not a file without hunks.
    it('keeps a GitHub file whose diff was withheld for size inline', async () => {
        const changedFiles = await githubFilesOf([
            {
                filename: 'src/big.ts',
                status: 'modified',
                additions: 4000,
                deletions: 10,
                changes: 4010,
            },
        ]);
        const result = await run([findingOn('src/big.ts', [3, 4])], {
            changedFiles,
        });

        expect(result.validSuggestionsByPR ?? []).toEqual([]);
        expect(
            (result.validSuggestions ?? []).map((s: any) => s.relevantFile),
        ).toEqual(['src/big.ts']);
    });

    // QA M32: the PR-level record was rebuilt from label, severity and rule
    // ids only, so the agent's name and color fell off the comment's tag and
    // the stored record no longer named the agent.
    it("keeps a custom agent's finding attached to its agent", async () => {
        const customAgent = {
            id: 'agent-ledger',
            name: 'Ledger Rules',
            color: '#7B1FA2',
        };
        const result = await run(
            [
                {
                    ...findingOn(RENAMED, [19, 19]),
                    label: 'custom_agent',
                    language: 'typescript',
                    existingCode: 'line 19',
                    customAgent,
                },
            ],
            {
                changedFiles: [
                    { filename: 'src/user.ts', patch: PATCH },
                    { filename: RENAMED, status: 'renamed' },
                ],
            },
        );

        expect(result.validSuggestionsByPR).toHaveLength(1);
        expect(result.validSuggestionsByPR[0]).toMatchObject({
            label: 'custom_agent',
            customAgent,
        });
    });
});

/**
 * QA M19 on #2671: a model wrote a range backwards (30-19) on a file whose
 * hunk covers 19-30. The overlap was measured with the ends as given, found
 * none, and the finding was dropped as out of diff before the providers'
 * own normalization could swap the ends.
 */
describe('a reversed line range on a file with hunks', () => {
    // One hunk covering lines 19-30 of the new file.
    const WIDE_PATCH = [
        '@@ -19,11 +19,12 @@',
        ...Array.from({ length: 11 }, (_, i) => ` line ${19 + i}`),
        '+line 30',
    ].join('\n');

    it('is snapped to the hunk instead of being dropped', () => {
        expect(
            snapLinesToDiff({ relevantLinesStart: 30, relevantLinesEnd: 19 }, [
                [19, 30],
            ]),
        ).toMatchObject({ relevantLinesStart: 19, relevantLinesEnd: 30 });
    });

    it.each([
        ['a model finding', { label: 'bug' }],
        [
            'a Kody Rule finding',
            { label: 'kody_rules', brokenKodyRulesIds: [DIFF_ONLY_RULE] },
        ],
    ])('stays inline, ascending, for %s', async (_, over) => {
        const result = await run(
            [
                {
                    relevantFile: 'src/user.ts',
                    relevantLinesStart: 30,
                    relevantLinesEnd: 19,
                    severity: 'high',
                    oneSentenceSummary: 'the session id leaks',
                    suggestionContent: 'the session id leaks into every event',
                    improvedCode: '',
                    ...over,
                },
            ],
            { changedFiles: [{ filename: 'src/user.ts', patch: WIDE_PATCH }] },
        );

        expect(
            (result.discardedSuggestions ?? []).map(
                (s: any) => s.priorityStatus,
            ),
        ).toEqual([]);
        expect(inlineSuggestionsOf(result)).toHaveLength(1);
        expect(inlineSuggestionsOf(result)[0]).toMatchObject({
            relevantLinesStart: 19,
            relevantLinesEnd: 30,
        });
    });
});

/**
 * #2941 — on GitLab a finding about lines the change removed was discarded
 * silently, since a removal-only hunk holds no added line. It is delivered as
 * an MR comment citing file:line; unchanged code with no removal next to it
 * stays out, and the diff the reviewer saw is the one the issue reported:
 * the removal is the file's first hunk, before an addition.
 */
describe('a GitLab finding on removed lines', () => {
    const FILE = 'billing/payments.py';
    // Removes the two restock lines (new side: they sat between 3 and 4),
    // then adds one line at 39.
    const PATCH_WITH_REMOVAL = [
        '@@ -1,7 +1,5 @@',
        ' def charge(order):',
        '     try:',
        '         pay(order)',
        '-        restock(order)',
        '-        notify(order)',
        '     except PaymentFailed:',
        '         raise',
        '@@ -38,3 +36,4 @@',
        '     done()',
        '+    audit(order)',
        '     return',
        '     # end',
    ].join('\n');
    const PATCH_NO_REMOVAL = [
        '@@ -1,4 +1,4 @@',
        ' def charge(order):',
        '     try:',
        '         pay(order)',
        '     except PaymentFailed:',
        '@@ -38,3 +38,4 @@',
        '     done()',
        '+    audit(order)',
        '     return',
        '     # end',
    ].join('\n');

    const finding = (start: number, end: number) => ({
        relevantFile: FILE,
        relevantLinesStart: start,
        relevantLinesEnd: end,
        label: 'general',
        severity: 'high',
        oneSentenceSummary:
            'the stock is no longer restored on a failed payment',
        suggestionContent:
            'the stock is no longer restored on a failed payment',
        improvedCode: '',
    });
    const gitlab = (patch: string) => ({
        platformType: 'GITLAB',
        changedFiles: [{ filename: FILE, patch }],
    });

    it('goes to the MR as a general comment citing file:line', async () => {
        const result = await run([finding(3, 4)], gitlab(PATCH_WITH_REMOVAL));

        expect(result.validSuggestionsByPR).toHaveLength(1);
        expect(result.validSuggestionsByPR[0].suggestionContent).toBe(
            `\`${FILE}:3\` — the stock is no longer restored on a failed payment`,
        );
        expect(result.validSuggestions ?? []).toEqual([]);
    });

    // A range over 15 lines reduces to its first line for the note, so the
    // span holds no added line while the range does: both checks must read
    // their own range. Line 1 is context, the removal follows line 4, and
    // line 14 is added.
    it('goes to the MR when a 20-line range holds the removal and an added line', async () => {
        // One hunk: the snap to the diff clamps a range to a single hunk.
        const patch = [
            '@@ -1,20 +1,20 @@',
            ...[1, 2, 3, 4].map((n) => ` ctx${n}();`),
            '-gone();',
            ...[5, 6, 7, 8, 9, 10, 11, 12, 13].map((n) => ` ctx${n}();`),
            '+added14();',
            ...[15, 16, 17, 18, 19, 20].map((n) => ` ctx${n}();`),
        ].join('\n');
        const result = await run([finding(1, 20)], gitlab(patch));

        expect(result.validSuggestionsByPR).toHaveLength(1);
        expect(result.validSuggestions ?? []).toEqual([]);
    });

    it('stays file-level when nothing was removed there', async () => {
        const result = await run([finding(3, 4)], gitlab(PATCH_NO_REMOVAL));

        expect(result.validSuggestionsByPR ?? []).toEqual([]);
        expect(result.validSuggestions).toHaveLength(1);
    });

    it('is not routed on GitHub, which anchors it on the context line', async () => {
        const result = await run([finding(3, 4)], {
            ...gitlab(PATCH_WITH_REMOVAL),
            platformType: 'GITHUB',
        });

        expect(result.validSuggestionsByPR ?? []).toEqual([]);
        expect(result.validSuggestions).toHaveLength(1);
    });
});
