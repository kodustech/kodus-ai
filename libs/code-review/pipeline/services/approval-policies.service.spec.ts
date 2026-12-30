import { prRiskDescriptionKey } from '@libs/code-review/domain/risk/risk-configuration';
import { NO_RATIONALE_FROM_MODEL } from '@libs/code-review/domain/approval/assess-policy-eligibility';
import {
    ApprovalPoliciesService,
    type ApprovalPoliciesRequest,
} from './approval-policies.service';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { LLM } from '@libs/llm/llm';
import {
    routeCodeReviewModel,
    routeReviewModelForMode,
} from '../stages/route-code-review-model';

jest.mock('@libs/llm/llm', () => ({ LLM: { run: jest.fn() } }));
const policy = {
    id: 'docs',
    name: 'Docs',
    enabled: true,
    instruction: 'Only documentation changes.',
};
const file = {
    filename: 'docs/readme.md',
    status: 'modified',
    additions: 1,
    deletions: 0,
    patch: '+New docs',
};
const live = {
    head: { sha: 'head' },
    base: { sha: 'base' },
    title: 'Update docs',
    body: '',
    user: { login: 'alice' },
    labels: ['docs'],
};
const request = (
    override: Partial<ApprovalPoliciesRequest> = {},
): ApprovalPoliciesRequest => ({
    organizationAndTeamData: { organizationId: 'org', teamId: 'team' },
    repository: { id: 'repo', name: 'acme/repo' },
    pullRequest: { number: 4, head: { sha: 'head' }, base: { sha: 'base' } },
    config: {
        pullRequestApprovalActive: true,
        riskAssessmentActive: false,
        approvalPolicies: [policy],
    } as any,
    platformType: PlatformType.GITHUB,
    reviewClean: true,
    ...override,
});
const code = {
    getPullRequest: jest.fn(),
    getFilesByPullRequestId: jest.fn(),
    getApprovalTeamMembership: jest.fn(),
};
const org = { findByKey: jest.fn() };
const access = { isEnabled: jest.fn() };
const permissions = { gateKodusCreditsForSlot: jest.fn() };
const service = () =>
    new ApprovalPoliciesService(
        code as any,
        org as any,
        access as any,
        permissions as any,
    );
beforeEach(() => {
    jest.resetAllMocks();
    code.getPullRequest.mockResolvedValue(live);
    code.getFilesByPullRequestId.mockResolvedValue([file]);
    access.isEnabled.mockResolvedValue(true);
    permissions.gateKodusCreditsForSlot.mockResolvedValue(undefined);
    jest.mocked(LLM.run).mockResolvedValue({ judgment: 'eligible' } as any);
});

it('never echoes private configuration errors in an approval decision', async () => {
    const input = request();
    input.config.reviewSettingsError =
        'PRIVATE-INSTRUCTIONS from a malformed saved setting';
    expect((await service().evaluate(input)).decision).toMatchObject({
        kind: 'hold',
        reason: 'Risk or approval settings are invalid. Check your configuration.',
    });
    expect(code.getPullRequest).not.toHaveBeenCalled();
});

it('uses the complete PR diff and persists explicit eligibility on the reviewed snapshot', async () => {
    const result = await service().evaluate(request());
    expect(result.decision).toMatchObject({
        kind: 'approve',
        matchedPolicy: { id: 'docs', name: 'Docs' },
        reviewedHeadSha: 'head',
        reviewedBaseSha: 'base',
    });
    expect(Object.values(result.eligibility)).toEqual([
        {
            status: 'eligible',
            key: expect.any(String),
            rationale: NO_RATIONALE_FROM_MODEL,
        },
    ]);
    expect(code.getFilesByPullRequestId).toHaveBeenCalledWith(
        expect.objectContaining({ headSha: 'head', prNumber: 4 }),
    );
    expect(LLM.run).toHaveBeenCalledTimes(1);
});

it('holds a line-limited policy for a modified binary renamed without a verified line count', async () => {
    code.getFilesByPullRequestId.mockResolvedValue([
        {
            filename: 'assets/new.bin',
            previous_filename: 'assets/old.bin',
            status: 'renamed',
            additions: 0,
            deletions: 0,
        },
    ]);
    const result = await service().evaluate(
        request({
            config: {
                ...request().config,
                approvalPolicies: [
                    {
                        id: 'small',
                        name: 'Small changes',
                        enabled: true,
                        maxChangedLines: 10,
                    },
                ],
            } as any,
        }),
    );
    expect(result.decision.kind).not.toBe('approve');
    expect(JSON.stringify(result.decision)).toContain('line-count-unavailable');
    expect(LLM.run).not.toHaveBeenCalled();
});

it.each([
    { reviewClean: false },
    { config: { ...request().config, pullRequestApprovalActive: false } },
    { pullRequest: { number: 4, head: { sha: 'head' } } },
])(
    'rejects unsafe or incomplete review states before provider/model work: %j',
    async (override) => {
        const result = await service().evaluate(request(override as any));
        expect(result.decision.kind).not.toBe('approve');
        expect(LLM.run).not.toHaveBeenCalled();
        expect(code.getPullRequest).not.toHaveBeenCalled();
    },
);

it('reuses exact eligibility without another model call or credit check', async () => {
    const first = await service().evaluate(request());
    jest.mocked(LLM.run).mockClear();
    permissions.gateKodusCreditsForSlot.mockClear();
    const second = await service().evaluate(
        request({ previousEligibility: first.eligibility }),
    );
    expect(second.decision.kind).toBe('approve');
    expect(LLM.run).not.toHaveBeenCalled();
    expect(permissions.gateKodusCreditsForSlot).not.toHaveBeenCalled();
});

it.each([{ byokModelId: 'pinned' }, { byokModel: 'gpt-4o-mini' }])(
    'reuses pipeline eligibility in cron with the same scoped model: %j',
    async (override) => {
        const stored = {
            version: 2,
            credentials: [
                { id: 'credential', provider: 'openai', apiKey: 'ciphertext' },
            ],
            models: [
                { id: 'default', credentialId: 'credential', model: 'gpt-4o' },
                {
                    id: 'pinned',
                    credentialId: 'credential',
                    model: 'gpt-4o-mini',
                },
            ],
            routing: { defaultModelId: 'default' },
        };
        org.findByKey.mockResolvedValue({ configValue: stored });
        const config = { ...request().config, ...override };
        const routed = routeCodeReviewModel(stored, config);
        expect(routed.resolvedModelSlot?.model).toBe('gpt-4o-mini');
        const pipeline = await service().evaluate(
            request({ config: { ...config, ...routed } }),
        );
        expect(pipeline.decision.kind).toBe('approve');
        jest.mocked(LLM.run).mockClear();
        permissions.gateKodusCreditsForSlot.mockClear();
        const cron = await service().evaluate(
            request({ config, previousEligibility: pipeline.eligibility }),
        );
        expect(cron.decision.kind).toBe('approve');
        expect(cron.eligibility).toEqual(pipeline.eligibility);
        expect(LLM.run).not.toHaveBeenCalled();
        expect(permissions.gateKodusCreditsForSlot).not.toHaveBeenCalled();
        const changed = await service().evaluate(
            request({
                config: { ...request().config, byokModelId: 'default' },
                previousEligibility: pipeline.eligibility,
            }),
        );
        expect(changed.decision.kind).toBe('approve');
        expect(LLM.run).toHaveBeenCalledTimes(1);
        expect(changed.eligibility).not.toEqual(pipeline.eligibility);
    },
);

it('invalidates cached eligibility when the PR body changes on the same head', async () => {
    const first = await service().evaluate(request());
    code.getPullRequest.mockResolvedValue({
        ...live,
        body: 'Change new behavior.',
    });
    jest.mocked(LLM.run).mockResolvedValue({ judgment: 'ineligible' } as any);
    expect(
        (
            await service().evaluate(
                request({ previousEligibility: first.eligibility }),
            )
        ).decision.kind,
    ).toBe('out-of-scope');
    expect(LLM.run).toHaveBeenCalledTimes(2);
});

it('does not reuse an unavailable result', async () => {
    jest.mocked(LLM.run).mockRejectedValueOnce(new Error('Timeout'));
    const first = await service().evaluate(request());
    expect(first.decision.kind).toBe('out-of-scope');
    const second = await service().evaluate(
        request({ previousEligibility: first.eligibility }),
    );
    expect(second.decision.kind).toBe('approve');
    expect(LLM.run).toHaveBeenCalledTimes(2);
});

describe('an instruction with no verdict (#2946)', () => {
    const undecided = (current = service()) =>
        jest
            .spyOn((current as any).logger, 'log')
            .mockImplementation(() => undefined);
    const failed = (current: ApprovalPoliciesService) =>
        jest
            .spyOn((current as any).logger, 'warn')
            .mockImplementation(() => undefined);

    it('reuses a verdict of too little evidence without another model call or credit check', async () => {
        jest.mocked(LLM.run).mockResolvedValue({
            judgment: 'insufficient-context',
            rationale: 'Nothing shows it was load-tested.',
        } as any);
        const first = await service().evaluate(request());
        expect(first.decision.kind).toBe('out-of-scope');
        expect(Object.values(first.eligibility)).toEqual([
            expect.objectContaining({
                status: 'unavailable',
                cause: 'insufficient-context',
            }),
        ]);
        jest.mocked(LLM.run).mockClear();
        permissions.gateKodusCreditsForSlot.mockClear();
        // Would flip to eligible if asked again: the stored verdict stands.
        jest.mocked(LLM.run).mockResolvedValue({
            judgment: 'eligible',
        } as any);
        const second = await service().evaluate(
            request({ previousEligibility: first.eligibility }),
        );
        expect(second.decision).toMatchObject({
            kind: 'out-of-scope',
            requiresHumanApproval: true,
        });
        expect(second.decision.policies?.[0]).toMatchObject({
            reason: 'instruction-insufficient-context',
            rationale: 'Nothing shows it was load-tested.',
        });
        expect(second.eligibility).toEqual(first.eligibility);
        expect(LLM.run).not.toHaveBeenCalled();
        expect(permissions.gateKodusCreditsForSlot).not.toHaveBeenCalled();
    });

    it('asks again once the PR changes', async () => {
        jest.mocked(LLM.run).mockResolvedValue({
            judgment: 'insufficient-context',
        } as any);
        const first = await service().evaluate(request());
        code.getPullRequest.mockResolvedValue({
            ...live,
            body: 'Load-tested in staging.',
        });
        jest.mocked(LLM.run).mockResolvedValue({
            judgment: 'eligible',
        } as any);
        const second = await service().evaluate(
            request({ previousEligibility: first.eligibility }),
        );
        expect(second.decision.kind).toBe('approve');
        expect(LLM.run).toHaveBeenCalledTimes(2);
    });

    it('does not reuse an undecided entry stored before causes existed', async () => {
        const first = await service().evaluate(request());
        const [key] = Object.keys(first.eligibility);
        const second = await service().evaluate(
            request({
                previousEligibility: {
                    [key]: {
                        status: 'unavailable',
                        key,
                        rationale: 'Unclear.',
                    },
                },
            }),
        );
        expect(second.decision.kind).toBe('approve');
        expect(LLM.run).toHaveBeenCalledTimes(2);
    });

    it('logs a new verdict of too little evidence with the PR and the policy', async () => {
        jest.mocked(LLM.run).mockResolvedValue({
            judgment: 'insufficient-context',
        } as any);
        const current = service();
        const log = undecided(current);
        await current.evaluate(request());
        expect(log).toHaveBeenCalledWith(
            expect.objectContaining({
                message: 'Approval eligibility instruction left undecided',
                metadata: {
                    organizationId: 'org',
                    teamId: 'team',
                    repositoryId: 'repo',
                    prNumber: 4,
                    policyId: 'docs',
                    headSha: 'head',
                    cause: 'insufficient-context',
                },
            }),
        );
        log.mockClear();
        const first = await current.evaluate(request());
        await current.evaluate(
            request({ previousEligibility: first.eligibility }),
        );
        // The cron re-checks every two minutes: a reused verdict stays quiet.
        expect(log).toHaveBeenCalledTimes(1);
    });

    it('names a blocked model route and retries it', async () => {
        org.findByKey.mockResolvedValue({
            configValue: {
                version: 2,
                credentials: [
                    { id: 'c1', provider: 'openai', apiKey: 'enc-key' },
                ],
                models: [],
                routing: {},
            },
        });
        const current = service();
        const warn = failed(current);
        const result = await current.evaluate(request());
        expect(result.decision.policies?.[0]).toMatchObject({
            status: 'unavailable',
            reason: 'instruction-check-failed',
        });
        expect(result.decision.requiresHumanApproval).toBeUndefined();
        expect(LLM.run).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({
                metadata: expect.objectContaining({
                    cause: 'model-unavailable',
                    policyId: 'docs',
                }),
            }),
        );

        // The next pass, with that result stored, checks the route again.
        const next = await current.evaluate(
            request({ previousEligibility: result.eligibility }),
        );
        expect(next.decision.policies?.[0]).toMatchObject({
            status: 'unavailable',
            reason: 'instruction-check-failed',
        });
        expect(org.findByKey).toHaveBeenCalledTimes(2);
        expect(warn).toHaveBeenCalledTimes(2);
    });

    it('never names exhausted credits in the comment, and leaves the log to the credit gate', async () => {
        permissions.gateKodusCreditsForSlot.mockResolvedValue('limit');
        const current = service();
        const warn = failed(current);
        const log = undecided(current);
        const result = await current.evaluate(request());
        expect(result.decision.reason).toBe(
            'No approval policy matched.\n- `Docs`: Kody could not check the eligibility instruction. It will try again.',
        );
        expect(LLM.run).not.toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalled();
        expect(log).not.toHaveBeenCalled();
    });

    it('reuses an unreadable diff without logging it again', async () => {
        code.getFilesByPullRequestId.mockResolvedValue([
            {
                filename: 'assets/logo.png',
                status: 'added',
                additions: 0,
                deletions: 0,
            },
        ]);
        const current = service();
        const log = undecided(current);
        const first = await current.evaluate(request());
        const [key] = Object.keys(first.eligibility);
        expect(first.eligibility).toEqual({
            [key]: { status: 'unavailable', key, cause: 'evidence-incomplete' },
        });
        expect(log).toHaveBeenCalledTimes(1);
        const second = await current.evaluate(
            request({ previousEligibility: first.eligibility }),
        );
        expect(second.decision.kind).toBe('out-of-scope');
        expect(second.decision.requiresHumanApproval).toBe(true);
        expect(second.decision.policies?.[0]?.reason).toBe(
            'instruction-diff-unreadable',
        );
        expect(second.eligibility).toEqual(first.eligibility);
        expect(log).toHaveBeenCalledTimes(1);
        expect(LLM.run).not.toHaveBeenCalled();
    });

    it('logs a judge that throws instead of swallowing it', async () => {
        const secret = 'private-token-canary';
        org.findByKey.mockRejectedValue(new TypeError(secret));
        const current = service();
        const warn = failed(current);
        const result = await current.evaluate(request());
        expect(result.decision.policies?.[0]).toMatchObject({
            status: 'unavailable',
            reason: 'instruction-check-failed',
        });
        expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({
                metadata: expect.objectContaining({
                    cause: 'error',
                    errorName: 'TypeError',
                    policyId: 'docs',
                }),
            }),
        );
        expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
    });
});

describe("Kody's own human-review label (#2946)", () => {
    const tooLittle = async () => {
        jest.mocked(LLM.run).mockResolvedValue({
            judgment: 'insufficient-context',
        } as any);
        const first = await service().evaluate(request());
        jest.mocked(LLM.run).mockClear();
        permissions.gateKodusCreditsForSlot.mockClear();
        // Would flip to eligible if asked again.
        jest.mocked(LLM.run).mockResolvedValue({ judgment: 'eligible' } as any);
        return first;
    };

    it('keeps reusing the verdict after Kody labels the PR for a human', async () => {
        const first = await tooLittle();
        code.getPullRequest.mockResolvedValue({
            ...live,
            labels: [...live.labels, 'kody-ready-for-human-review'],
        });
        const next = await service().evaluate(
            request({ previousEligibility: first.eligibility }),
        );
        expect(next.decision.kind).toBe('out-of-scope');
        expect(next.decision.requiresHumanApproval).toBe(true);
        expect(next.decision.policies?.[0]?.reason).toBe(
            'instruction-insufficient-context',
        );
        expect(next.eligibility).toEqual(first.eligibility);
        expect(LLM.run).not.toHaveBeenCalled();
        expect(permissions.gateKodusCreditsForSlot).not.toHaveBeenCalled();
    });

    it('ignores a custom label name in any case, with the setting on or off', async () => {
        const config = {
            ...request().config,
            humanReviewLabelEnabled: false,
            humanReviewLabelName: 'needs-human',
        } as any;
        code.getPullRequest.mockResolvedValue({
            ...live,
            labels: ['Needs-Human', ...live.labels],
        });
        jest.mocked(LLM.run).mockResolvedValue({
            judgment: 'insufficient-context',
        } as any);
        const labelled = await service().evaluate(request({ config }));
        code.getPullRequest.mockResolvedValue(live);
        const removed = await service().evaluate(
            request({ config, previousEligibility: labelled.eligibility }),
        );
        expect(removed.eligibility).toEqual(labelled.eligibility);
        expect(LLM.run).toHaveBeenCalledTimes(1);
    });

    it('asks again when someone else adds a label', async () => {
        const first = await tooLittle();
        code.getPullRequest.mockResolvedValue({
            ...live,
            labels: [...live.labels, 'load-tested'],
        });
        const next = await service().evaluate(
            request({ previousEligibility: first.eligibility }),
        );
        expect(next.decision.kind).toBe('approve');
        expect(LLM.run).toHaveBeenCalledTimes(1);
    });

    it('keeps the label when the team uses that name as an approval condition', async () => {
        const config = {
            ...request().config,
            approvalPolicies: [
                policy,
                {
                    id: 'labelled',
                    name: 'Labelled',
                    enabled: false,
                    labels: ['Kody-Ready-For-Human-Review'],
                },
            ],
        } as any;
        jest.mocked(LLM.run).mockResolvedValue({
            judgment: 'insufficient-context',
        } as any);
        const first = await service().evaluate(request({ config }));
        code.getPullRequest.mockResolvedValue({
            ...live,
            labels: [...live.labels, 'kody-ready-for-human-review'],
        });
        await service().evaluate(
            request({ config, previousEligibility: first.eligibility }),
        );
        expect(LLM.run).toHaveBeenCalledTimes(2);
    });

    it("never shows Kody's label to the model", async () => {
        code.getPullRequest.mockResolvedValue({
            ...live,
            labels: ['kody-ready-for-human-review', 'docs'],
        });
        await service().evaluate(request());
        expect(LLM.run).toHaveBeenCalledTimes(1);
        const call = jest.mocked(LLM.run).mock.calls[0][0] as { user: string };
        expect(JSON.parse(call.user).labels).toEqual(['docs']);
        expect(JSON.stringify(call)).not.toContain(
            'kody-ready-for-human-review',
        );
    });
});

describe('an Ultra review (#2946)', () => {
    const stored = {
        version: 2,
        credentials: [
            { id: 'credential', provider: 'openai', apiKey: 'ciphertext' },
        ],
        models: [
            { id: 'default', credentialId: 'credential', model: 'gpt-4o' },
            { id: 'pinned', credentialId: 'credential', model: 'gpt-4o-mini' },
        ],
        routing: { defaultModelId: 'default' },
    };

    it("lets the cron reuse the verdict the review stored on the org's model", async () => {
        org.findByKey.mockResolvedValue({ configValue: stored });
        const config = { ...request().config, byokModelId: 'pinned' };
        const routed = routeReviewModelForMode(stored, config, {
            ultra: true,
        });
        expect(routed.resolvedModelSlot?.model).toBe('gpt-4o');
        const review = await service().evaluate(
            request({ config: { ...config, ...routed } }),
        );
        jest.mocked(LLM.run).mockClear();
        const cron = await service().evaluate(
            request({
                config,
                ultra: true,
                previousEligibility: review.eligibility,
            }),
        );
        expect(cron.eligibility).toEqual(review.eligibility);
        expect(LLM.run).not.toHaveBeenCalled();
    });
});

it('reuses the independently fetched complete diff instead of fetching again', async () => {
    await service().evaluate(request({ fullPrFiles: [file] as any }));
    expect(code.getFilesByPullRequestId).not.toHaveBeenCalled();
    expect(LLM.run).toHaveBeenCalledTimes(1);
});

it.each([
    [
        'a push during the review, with risk left unavailable by it',
        { ...live, head: { sha: 'pushed' } },
        'A newer commit arrived while Kody reviewed this one; Kody decides on the next reviewed commit.',
    ],
    [
        'a moved target branch',
        { ...live, base: { sha: 'moved' } },
        'The target branch changed during the review, so this review cannot approve the PR.',
    ],
    [
        'an unreadable PR',
        null,
        'Kody could not read the current PR from the Git provider.',
    ],
])('names %s in the hold (#2534)', async (_, current, reason) => {
    code.getPullRequest.mockResolvedValue(current);
    const input = request({
        risk: {
            status: 'unavailable',
            reason: 'The PR changed while Kody was reading its diff.',
        },
    });
    input.config.riskAssessmentActive = true;
    expect((await service().evaluate(input)).decision).toMatchObject({
        kind: 'hold',
        reason,
    });
});

// Unavailable risk reads the PR once, so a push that caused it is named.
it('still holds on unavailable risk when the PR has not changed', async () => {
    const input = request({
        risk: { status: 'unavailable', reason: 'Model failed.' },
    });
    input.config.riskAssessmentActive = true;
    expect((await service().evaluate(input)).decision).toMatchObject({
        kind: 'hold',
        reason: 'Risk assessment is unavailable: Model failed.',
    });
    expect(code.getPullRequest).toHaveBeenCalledTimes(1);
    expect(LLM.run).not.toHaveBeenCalled();
});

it('lists every policy as not evaluated when risk holds before any is judged', async () => {
    const input = request({
        risk: { status: 'unavailable', reason: 'Model failed.' },
    });
    input.config.riskAssessmentActive = true;
    input.config.approvalPolicies = [
        policy,
        { ...policy, id: 'off', name: 'Off policy', enabled: false },
    ] as any;
    const { decision } = await service().evaluate(input);
    expect(decision.policies).toEqual([
        {
            policyId: policy.id,
            policyName: policy.name,
            status: 'not-evaluated',
            reason: 'unjudged',
        },
        {
            policyId: 'off',
            policyName: 'Off policy',
            status: 'disabled',
            reason: 'disabled',
        },
    ]);
    expect(LLM.run).not.toHaveBeenCalled();
});

it('lists the policies as not checked when the review was not clean', async () => {
    const { decision } = await service().evaluate(
        request({ reviewClean: false }),
    );
    expect(decision).toMatchObject({
        kind: 'hold',
        reason: 'The review is not clean or did not complete.',
        policies: [
            {
                policyId: policy.id,
                status: 'not-evaluated',
                reason: 'unjudged',
            },
        ],
    });
    expect(LLM.run).not.toHaveBeenCalled();
});

it('keeps the judged policies beside the hold when the PR changes at the end', async () => {
    code.getPullRequest
        .mockResolvedValueOnce(live)
        .mockResolvedValue({ ...live, base: { sha: 'new-base' } });
    const { decision } = await service().evaluate(request());
    expect(decision.kind).toBe('hold');
    expect(decision.policies?.[0]).toMatchObject({
        policyId: policy.id,
        status: 'matched',
    });
});

it('does not say the PR changed when the final read returns nothing', async () => {
    code.getPullRequest.mockResolvedValueOnce(live).mockResolvedValue(null);
    const { decision } = await service().evaluate(request());
    expect(decision).toMatchObject({
        kind: 'hold',
        reason: 'Kody could not read the current PR from the Git provider.',
        policies: [{ policyId: policy.id, status: 'matched' }],
    });
});

it('prevents approval when the head or base changes while eligibility runs', async () => {
    code.getPullRequest
        .mockResolvedValueOnce(live)
        .mockResolvedValue({ ...live, base: { sha: 'new-base' } });
    expect((await service().evaluate(request())).decision).toMatchObject({
        kind: 'hold',
        reason: expect.stringContaining('changed'),
    });
});

it.each([
    { labels: [] },
    { body: 'New description' },
    { user: { login: 'bob' } },
])(
    'invalidates approval for same-head metadata changes while the model runs: %j',
    async (change) => {
        code.getPullRequest
            .mockResolvedValueOnce(live)
            .mockResolvedValue({ ...live, ...change });
        expect((await service().evaluate(request())).decision.kind).toBe(
            'hold',
        );
    },
);

it('holds for missing files, inaccessible provider or insufficient credits', async () => {
    code.getFilesByPullRequestId.mockResolvedValue([]);
    expect((await service().evaluate(request())).decision.kind).toBe('hold');
    code.getFilesByPullRequestId.mockResolvedValue([file]);
    permissions.gateKodusCreditsForSlot.mockResolvedValue('limit');
    expect((await service().evaluate(request())).decision.kind).toBe(
        'out-of-scope',
    );
    expect(LLM.run).not.toHaveBeenCalled();
});

it('keeps an explicit empty policy list empty', async () => {
    const result = await service().evaluate(
        request({ config: { ...request().config, approvalPolicies: [] } }),
    );
    expect(result.decision.kind).toBe('hold');
    expect(LLM.run).not.toHaveBeenCalled();
});

it('preserves unrestricted legacy approval without conditional feature access', async () => {
    access.isEnabled.mockResolvedValue(false);
    const config = {
        ...request().config,
        approvalPolicies: [
            {
                id: 'legacy-approval',
                name: 'Existing approval policy',
                enabled: true,
            },
        ],
    };
    expect((await service().evaluate(request({ config }))).decision.kind).toBe(
        'approve',
    );
    expect(LLM.run).not.toHaveBeenCalled();
});

it('preserves ignored legacy Bitbucket labels without allowing new label conditions', async () => {
    const config = {
        ...request().config,
        approvalPolicies: [
            {
                id: 'legacy-approval',
                name: 'Existing approval policy',
                enabled: true,
                labels: ['legacy-label'],
            },
        ],
    };
    expect(
        (
            await service().evaluate(
                request({ config, platformType: PlatformType.BITBUCKET }),
            )
        ).decision.kind,
    ).toBe('approve');
    config.approvalPolicies[0].id = 'new-policy';
    expect(
        (
            await service().evaluate(
                request({ config, platformType: PlatformType.BITBUCKET }),
            )
        ).decision.kind,
    ).toBe('out-of-scope');
});

it('performs team membership lookups afresh even when eligibility was cached', async () => {
    const config = {
        ...request().config,
        approvalPolicies: [{ ...policy, authorTeams: ['acme/docs'] }],
    };
    code.getApprovalTeamMembership
        .mockResolvedValueOnce('member')
        .mockResolvedValue('not-member');
    const first = await service().evaluate(request({ config }));
    expect(first.decision.kind).toBe('approve');
    const second = await service().evaluate(
        request({ config, previousEligibility: first.eligibility }),
    );
    expect(second.decision.kind).toBe('out-of-scope');
    expect(code.getApprovalTeamMembership).toHaveBeenCalledTimes(2);
    expect(LLM.run).toHaveBeenCalledTimes(1);
});

it('reports the failing approval phase without exporting private error content', async () => {
    const current = service();
    const warn = jest
        .spyOn((current as any).logger, 'warn')
        .mockImplementation(() => undefined);
    const secret = 'private-token-canary';
    const error = new TypeError(secret);
    error.stack = `TypeError: ${secret}\n at libs/code-review/${secret}.ts:123:1`;
    code.getPullRequest.mockRejectedValue(error);
    try {
        expect((await current.evaluate(request())).decision).toMatchObject({
            kind: 'hold',
            reason: 'Approval conditions could not be verified.',
        });
        expect(warn).toHaveBeenCalledWith(
            expect.objectContaining({
                metadata: expect.objectContaining({
                    phase: 'pr-snapshot',
                    errorType: 'TypeError',
                    repositoryId: 'repo',
                }),
            }),
        );
        expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
        expect(warn.mock.calls[0][0]).not.toHaveProperty('error');
    } finally {
        warn.mockRestore();
    }
});

it('decides on fixed conditions alone: no risk veto, no instruction call, no final re-read', async () => {
    const input = request({
        fixedConditionsOnly: true,
        risk: { status: 'unavailable', reason: 'Stale.' } as any,
    });
    input.config.riskAssessmentActive = true;
    expect((await service().evaluate(input)).decision).toMatchObject({
        kind: 'approve',
        matchedPolicy: { id: 'docs' },
    });
    expect(LLM.run).not.toHaveBeenCalled();
    expect(code.getPullRequest).toHaveBeenCalledTimes(1);

    code.getPullRequest.mockResolvedValue({ ...live, labels: [] });
    const labelled = request({
        fixedConditionsOnly: true,
        config: {
            ...request().config,
            approvalPolicies: [{ ...policy, labels: ['ready'] }],
        } as any,
    });
    expect((await service().evaluate(labelled)).decision.kind).toBe(
        'out-of-scope',
    );
});

it.each(['current', 'stale head', 'stale base', 'stale description'])(
    'marks only verified risk for human approval (%s)',
    async (scenario) => {
        const input = request({
            risk: {
                status: 'assessed',
                riskIdentified: true,
                reason: 'risk',
                snapshot: {
                    organizationId: 'org',
                    repositoryId: 'repo',
                    prNumber: 4,
                    assessmentKey: 'assessment',
                    headSha: scenario === 'stale head' ? 'older' : 'head',
                    baseSha: scenario === 'stale base' ? 'older' : 'base',
                    descriptionKey:
                        scenario === 'stale description'
                            ? 'older'
                            : prRiskDescriptionKey(live),
                },
            },
        });
        input.config.riskAssessmentActive = true;
        const { decision } = await service().evaluate(input);
        expect(decision.kind).toBe('hold');
        expect(decision.requiresHumanApproval === true).toBe(
            scenario === 'current',
        );
        expect(LLM.run).not.toHaveBeenCalled();
    },
);
