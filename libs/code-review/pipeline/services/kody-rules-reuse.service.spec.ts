import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import { DeliveryStatus } from '@libs/platformData/domain/pullRequests/enums/deliveryStatus.enum';
import { PriorityStatus } from '@libs/platformData/domain/pullRequests/enums/priorityStatus.enum';

import {
    KODY_RULES_REUSE_STAGE_NAME,
    KodyRulesReuseService,
    kodyRulesCheckedCount,
    reviewedHeadSha,
    stampExecution,
} from './kody-rules-reuse.service';

const HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const BASE = 'main';
const CURRENT = 'exec-current';
const PREVIOUS = 'exec-previous';

const makeContext = (over: Record<string, any> = {}) =>
    ({
        origin: 'command',
        teamAutomationId: 'ta-1',
        organizationAndTeamData: { organizationId: 'org-1', teamId: 'team-1' },
        repository: { id: 'repo-1', name: 'repo' },
        pullRequest: { number: 7, head: { sha: HEAD }, base: { ref: BASE } },
        prAllCommits: [{ sha: HEAD }],
        pipelineMetadata: {
            lastExecution: {
                uuid: CURRENT,
                createdAt: new Date('2026-12-01T10:00:00Z'),
            },
        },
        ...over,
    }) as any;

// Inline findings are saved with a delivery status and no priority.
const ruleFinding = (over: Record<string, any> = {}) => ({
    label: 'kody_rules',
    executionId: PREVIOUS,
    deliveryStatus: DeliveryStatus.SENT,
    ...over,
});

const prLevelRuleFinding = (over: Record<string, any> = {}) =>
    ruleFinding({ priorityStatus: PriorityStatus.PRIORITIZED, ...over });

const setup = (
    opts: {
        previous?: any;
        marks?: any[];
        fileSuggestions?: any[];
        prLevelSuggestions?: any[];
        saveRows?: Record<string, any[]>;
    } = {},
) => {
    const automationExecutionService = {
        findPreviousPullRequestExecution: jest
            .fn()
            .mockResolvedValue(
                'previous' in opts
                    ? opts.previous
                    : { uuid: PREVIOUS, status: AutomationStatus.ERROR },
            ),
        findSuccessfulStageLogs: jest
            .fn()
            .mockImplementation(async (_uuid: string, stageName: string) =>
                stageName === KODY_RULES_REUSE_STAGE_NAME
                    ? (
                          opts.marks ?? [
                              { headSha: HEAD, baseRef: BASE, ruleFindings: 1 },
                          ]
                      ).map((metadata) => ({ metadata }))
                    : (opts.saveRows?.[stageName] ?? [
                          { metadata: { suggestionsSaved: true } },
                      ]),
            ),
        updateCodeReview: jest
            .fn()
            .mockResolvedValue({ stageLog: { uuid: 'row-1' } }),
        updateStageLog: jest.fn().mockResolvedValue(undefined),
    };
    const pullRequestsService = {
        findByNumberAndRepositoryId: jest.fn().mockResolvedValue({
            files: [
                {
                    suggestions: opts.fileSuggestions ?? [ruleFinding()],
                },
            ],
            prLevelSuggestions: opts.prLevelSuggestions ?? [],
        }),
    };
    const service = new KodyRulesReuseService(
        automationExecutionService as any,
        pullRequestsService as any,
    );
    return { service, automationExecutionService, pullRequestsService };
};

describe('KodyRulesReuseService.decide', () => {
    it('reuses when the previous execution failed on this commit with every rule finding delivered', async () => {
        const { service, automationExecutionService } = setup();

        const decision = await service.decide(makeContext());

        expect(decision).toEqual({
            reused: true,
            mark: {
                headSha: HEAD,
                baseRef: BASE,
                ruleFindings: 1,
                reusedFrom: PREVIOUS,
            },
        });
        expect(
            automationExecutionService.findPreviousPullRequestExecution,
        ).toHaveBeenCalledWith({
            teamAutomationId: 'ta-1',
            repositoryId: 'repo-1',
            pullRequestNumber: 7,
            excludeUuid: CURRENT,
            before: new Date('2026-12-01T10:00:00Z'),
        });
        expect(
            automationExecutionService.findSuccessfulStageLogs,
        ).toHaveBeenCalledWith(PREVIOUS, KODY_RULES_REUSE_STAGE_NAME);
        expect(
            automationExecutionService.findSuccessfulStageLogs,
        ).toHaveBeenCalledWith(PREVIOUS, 'CreateFileCommentsStage');
    });

    it('reads the rule findings of the execution a reused mark points to', async () => {
        const { service } = setup({
            marks: [
                {
                    headSha: HEAD,
                    baseRef: BASE,
                    ruleFindings: 1,
                    reusedFrom: 'exec-first',
                },
            ],
            fileSuggestions: [ruleFinding({ executionId: 'exec-first' })],
        });

        const decision = await service.decide(makeContext());

        expect(decision.reused).toBe(true);
        expect(decision.mark?.reusedFrom).toBe('exec-first');
    });

    it.each([
        ['command-force', 'not_command'],
        ['pull_request', 'not_command'],
    ])('runs on origin %s', async (origin, reason) => {
        const { service, automationExecutionService } = setup();
        const decision = await service.decide(makeContext({ origin }));
        expect(decision).toEqual({ reused: false, reason });
        expect(
            automationExecutionService.findPreviousPullRequestExecution,
        ).not.toHaveBeenCalled();
    });

    it('runs when the command asked for a mode', async () => {
        const { service } = setup();
        const decision = await service.decide(
            makeContext({ requestedReviewMode: 'heavy' }),
        );
        expect(decision).toEqual({ reused: false, reason: 'mode_flag' });
    });

    it('runs without a current execution', async () => {
        const { service } = setup();
        const decision = await service.decide(
            makeContext({ pipelineMetadata: {} }),
        );
        expect(decision).toEqual({ reused: false, reason: 'no_execution' });
    });

    it.each([
        AutomationStatus.SUCCESS,
        AutomationStatus.PARTIAL_ERROR,
        AutomationStatus.SKIPPED,
        AutomationStatus.IN_PROGRESS,
    ])('runs when the previous execution is %s', async (status) => {
        const { service } = setup({
            previous: { uuid: PREVIOUS, status },
        });
        const decision = await service.decide(makeContext());
        expect(decision).toEqual({
            reused: false,
            reason: 'previous_not_error',
        });
    });

    it('runs on the first execution of the PR', async () => {
        const { service } = setup({ previous: null });
        const decision = await service.decide(makeContext());
        expect(decision).toEqual({
            reused: false,
            reason: 'previous_not_error',
        });
    });

    it('runs when the failed execution left no mark', async () => {
        const { service } = setup({ marks: [] });
        const decision = await service.decide(makeContext());
        expect(decision).toEqual({ reused: false, reason: 'no_mark' });
    });

    it('runs when a new commit was pushed', async () => {
        const { service } = setup({
            marks: [
                { headSha: 'f'.repeat(40), baseRef: BASE, ruleFindings: 1 },
            ],
        });
        const decision = await service.decide(makeContext());
        expect(decision).toEqual({ reused: false, reason: 'head_changed' });
    });

    it.each([DeliveryStatus.FAILED, DeliveryStatus.FAILED_LINES_MISMATCH])(
        'runs when an inline rule finding is %s',
        async (deliveryStatus) => {
            const { service } = setup({
                fileSuggestions: [
                    ruleFinding(),
                    ruleFinding({ deliveryStatus }),
                ],
            });
            const decision = await service.decide(makeContext());
            expect(decision).toEqual({
                reused: false,
                reason: 'undelivered_findings',
            });
        },
    );

    it.each([
        PriorityStatus.WITHHELD_BY_REPEAT_CHECK,
        PriorityStatus.DISCARDED_BY_VERIFY_ERROR,
    ])(
        'runs when a rule finding is %s, a check with no verdict',
        async (priorityStatus) => {
            const { service } = setup({
                fileSuggestions: [
                    ruleFinding(),
                    ruleFinding({
                        priorityStatus,
                        deliveryStatus: DeliveryStatus.NOT_SENT,
                    }),
                ],
            });
            const decision = await service.decide(makeContext());
            expect(decision).toEqual({
                reused: false,
                reason: 'undelivered_findings',
            });
        },
    );

    it.each([DeliveryStatus.NOT_SENT, DeliveryStatus.FAILED, undefined])(
        'runs when a prioritized PR-level rule finding is %s',
        async (deliveryStatus) => {
            const { service } = setup({
                prLevelSuggestions: [
                    prLevelRuleFinding(),
                    prLevelRuleFinding({ deliveryStatus }),
                ],
            });
            const decision = await service.decide(makeContext());
            expect(decision).toEqual({
                reused: false,
                reason: 'undelivered_findings',
            });
        },
    );

    it('runs when the file-level save never finished, even with PR-level findings sent', async () => {
        const { service, pullRequestsService } = setup({
            marks: [{ headSha: HEAD, baseRef: BASE, ruleFindings: 3 }],
            fileSuggestions: [],
            prLevelSuggestions: [prLevelRuleFinding()],
            saveRows: { CreateFileCommentsStage: [] },
        });
        const decision = await service.decide(makeContext());
        expect(decision).toEqual({
            reused: false,
            reason: 'save_unconfirmed',
        });
        expect(
            pullRequestsService.findByNumberAndRepositoryId,
        ).not.toHaveBeenCalled();
    });

    it.each([
        ['CreateFileCommentsStage', false],
        ['CreateFileCommentsStage', undefined],
        ['CreatePrLevelCommentsStage', false],
    ])(
        'runs when %s finished without storing its findings (%s)',
        async (stageName, suggestionsSaved) => {
            const { service } = setup({
                prLevelSuggestions: [prLevelRuleFinding()],
                saveRows: {
                    [stageName]: [{ metadata: { suggestionsSaved } }],
                },
            });
            const decision = await service.decide(makeContext());
            expect(decision).toEqual({
                reused: false,
                reason: 'save_unconfirmed',
            });
        },
    );

    it.each([
        ['the PR was retargeted', { ref: 'release' }],
        ['the target branch is unknown', undefined],
    ])('runs when %s', async (_label, base) => {
        const { service } = setup();
        const decision = await service.decide(
            makeContext({
                pullRequest: { number: 7, head: { sha: HEAD }, base },
            }),
        );
        expect(decision).toEqual({ reused: false, reason: 'base_changed' });
    });

    it('runs on a mark without the target branch', async () => {
        const { service } = setup({
            marks: [{ headSha: HEAD, ruleFindings: 1 }],
        });
        const decision = await service.decide(makeContext());
        expect(decision).toEqual({ reused: false, reason: 'no_mark' });
    });

    it('checks the saves of the execution a reused mark points to', async () => {
        const { service, automationExecutionService } = setup({
            marks: [
                {
                    headSha: HEAD,
                    baseRef: BASE,
                    ruleFindings: 1,
                    reusedFrom: 'exec-first',
                },
            ],
            fileSuggestions: [ruleFinding({ executionId: 'exec-first' })],
        });
        await service.decide(makeContext());
        expect(
            automationExecutionService.findSuccessfulStageLogs,
        ).toHaveBeenCalledWith('exec-first', 'CreateFileCommentsStage');
    });

    it('reuses past rule findings that were discarded, never prioritized', async () => {
        const { service } = setup({
            fileSuggestions: [
                ruleFinding(),
                ruleFinding({
                    priorityStatus: PriorityStatus.DISCARDED_BY_SEVERITY,
                    deliveryStatus: DeliveryStatus.NOT_SENT,
                }),
            ],
        });
        const decision = await service.decide(makeContext());
        expect(decision.reused).toBe(true);
    });

    it('ignores undelivered findings of other executions and other agents', async () => {
        const { service } = setup({
            fileSuggestions: [
                ruleFinding(),
                ruleFinding({
                    executionId: 'exec-older',
                    deliveryStatus: DeliveryStatus.NOT_SENT,
                }),
                ruleFinding({
                    label: 'bug',
                    deliveryStatus: DeliveryStatus.NOT_SENT,
                }),
            ],
        });
        const decision = await service.decide(makeContext());
        expect(decision.reused).toBe(true);
    });

    it('runs when the mark counts rule findings and none was saved for that execution', async () => {
        const { service } = setup({ fileSuggestions: [] });
        const decision = await service.decide(makeContext());
        expect(decision).toEqual({
            reused: false,
            reason: 'findings_not_saved',
        });
    });

    it('never reuses on suggestions saved without an execution id', async () => {
        const { service } = setup({
            fileSuggestions: [ruleFinding({ executionId: undefined })],
        });
        const decision = await service.decide(makeContext());
        expect(decision).toEqual({
            reused: false,
            reason: 'findings_not_saved',
        });
    });

    it('reuses a clean run with no rule findings', async () => {
        const { service } = setup({
            marks: [{ headSha: HEAD, baseRef: BASE, ruleFindings: 0 }],
            fileSuggestions: [],
        });
        const decision = await service.decide(makeContext());
        expect(decision.reused).toBe(true);
    });

    it('runs the rules when a lookup throws', async () => {
        const { service, automationExecutionService } = setup();
        automationExecutionService.findSuccessfulStageLogs.mockRejectedValue(
            new Error('db down'),
        );
        const decision = await service.decide(makeContext());
        expect(decision).toEqual({ reused: false, reason: 'lookup_failed' });
    });
});

describe('KodyRulesReuseService.writeMark', () => {
    it('creates the row in progress, then finishes it on the row alone', async () => {
        const { service, automationExecutionService } = setup();

        await service.writeMark(makeContext(), {
            headSha: HEAD,
            baseRef: BASE,
            ruleFindings: 2,
        });

        expect(
            automationExecutionService.updateCodeReview,
        ).toHaveBeenCalledWith(
            { uuid: CURRENT },
            { status: AutomationStatus.IN_PROGRESS },
            expect.any(String),
            KODY_RULES_REUSE_STAGE_NAME,
            expect.objectContaining({
                headSha: HEAD,
                baseRef: BASE,
                ruleFindings: 2,
            }),
        );
        expect(automationExecutionService.updateStageLog).toHaveBeenCalledWith(
            'row-1',
            expect.objectContaining({
                status: AutomationStatus.SUCCESS,
                metadata: expect.objectContaining({
                    headSha: HEAD,
                    ruleFindings: 2,
                }),
            }),
        );
    });

    it('writes nothing without the current execution', async () => {
        const { service, automationExecutionService } = setup();
        await service.writeMark(makeContext({ pipelineMetadata: {} }), {
            headSha: HEAD,
            baseRef: BASE,
            ruleFindings: 0,
        });
        expect(
            automationExecutionService.updateCodeReview,
        ).not.toHaveBeenCalled();
    });

    it('never throws when the write fails', async () => {
        const { service, automationExecutionService } = setup();
        automationExecutionService.updateCodeReview.mockRejectedValue(
            new Error('db down'),
        );
        await expect(
            service.writeMark(makeContext(), {
                headSha: HEAD,
                baseRef: BASE,
                ruleFindings: 0,
            }),
        ).resolves.toBeUndefined();
    });
});

describe('kodyRulesCheckedCount', () => {
    const rulesResult = (over: Record<string, any> = {}) => ({
        agentName: 'kodus-rules-review-agent',
        suggestions: [{}, {}],
        turnsUsed: 3,
        durationMs: 1,
        shardsRun: 3,
        shardsErrored: 0,
        evidenceSkipped: 0,
        ...over,
    });

    it('counts the rule findings when every shard answered', () => {
        expect(
            kodyRulesCheckedCount({
                agentResults: [rulesResult()],
                failures: [
                    {
                        agentName: 'generalist',
                        category: 'generalist',
                        error: new Error('quota'),
                        durationMs: 0,
                    },
                ],
                incomplete: [],
            }),
        ).toBe(2);
    });

    it.each([
        ['a shard errored', { shardsErrored: 1 }],
        ['evidence went unchecked', { evidenceSkipped: 2 }],
        ['the shard counts are missing', { shardsErrored: undefined }],
        ['the agent hit its limit', { hitHardLimit: true }],
        [
            'a rule was dropped for missing context',
            { warnings: [{ kind: 'RULE_CONTEXT_UNAVAILABLE' }] },
        ],
        [
            'an evidence check failed',
            { warnings: [{ kind: 'KODY_RULES_PARTIAL' }] },
        ],
    ])('is undefined when %s', (_label, over) => {
        expect(
            kodyRulesCheckedCount({
                agentResults: [rulesResult(over)],
                failures: [],
                incomplete: [],
            }),
        ).toBeUndefined();
    });

    it('is undefined when the rules agent failed or did not run', () => {
        expect(
            kodyRulesCheckedCount({
                agentResults: [],
                failures: [
                    {
                        agentName: 'kody-rules',
                        category: 'kody-rules',
                        error: new Error('all shards failed'),
                        durationMs: 0,
                    },
                ],
                incomplete: [],
            }),
        ).toBeUndefined();
        expect(
            kodyRulesCheckedCount({
                agentResults: [],
                failures: [],
                incomplete: [],
            }),
        ).toBeUndefined();
    });
});

describe('reviewedHeadSha', () => {
    it('expands a short head sha to the PR commit', () => {
        expect(
            reviewedHeadSha({
                pullRequest: { head: { sha: HEAD.slice(0, 12) } } as any,
                prAllCommits: [{ sha: 'b'.repeat(40) }, { sha: HEAD }] as any,
            }),
        ).toBe(HEAD);
    });

    it('falls back to the head sha when the commits are unknown', () => {
        expect(
            reviewedHeadSha({
                pullRequest: { head: { sha: HEAD } } as any,
                prAllCommits: undefined,
            }),
        ).toBe(HEAD);
    });
});

describe('stampExecution', () => {
    it('stamps each suggestion with the execution', () => {
        expect(stampExecution([{ id: 'a' }], 'exec-1')).toEqual([
            { id: 'a', executionId: 'exec-1' },
        ]);
    });

    it('leaves suggestions as they are without an execution', () => {
        const list = [{ id: 'a' }];
        expect(stampExecution(list, undefined)).toBe(list);
    });
});
