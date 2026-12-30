import type { NamedApprovalPolicy } from '@libs/core/infrastructure/config/types/general/approval-policies';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { prRiskDescriptionKey } from '../risk/risk-configuration';
import {
    approvalPoliciesFromConfig,
    eligibilityReusable,
    evaluateApprovalPolicies,
    policyReasonText,
    type ApprovalPolicyInput,
    type PolicyEligibility,
} from './approval-policies';

const policy = (
    id: string,
    over: Partial<NamedApprovalPolicy> = {},
): NamedApprovalPolicy => ({ id, name: id, enabled: true, ...over });
const file = (filename: string) => ({
    filename,
    additions: 1,
    deletions: 0,
    patch: '+change',
});
const assessedDescription = { title: 'Update docs', body: 'Fix examples' };
const run = (over: Partial<ApprovalPolicyInput> = {}) =>
    evaluateApprovalPolicies({
        approvalActive: true,
        reviewClean: true,
        riskEnabled: false,
        currentHeadSha: 'head',
        currentBaseSha: 'base',
        currentDescription: assessedDescription,
        policies: [policy('Docs', { includedFiles: ['docs/**'] })],
        files: [file('docs/readme.md')],
        ...over,
    });
const risk = (riskIdentified: boolean) => ({
    status: 'assessed' as const,
    riskIdentified,
    reason: 'Assessment reason.',
    snapshot: {
        organizationId: 'org',
        repositoryId: 'repo',
        prNumber: 1,
        baseSha: 'base',
        headSha: 'head',
        assessmentKey: 'key',
        descriptionKey: prRiskDescriptionKey(assessedDescription),
    },
});

it('allows non-overlapping policies to approve only their own PRs', async () => {
    const policies = [
        policy('Docs', { includedFiles: ['docs/**'] }),
        policy('Dependencies', {
            includedFiles: ['package.json', 'yarn.lock'],
            authors: ['dependabot[bot]'],
        }),
    ];
    expect((await run({ policies })).matchedPolicy?.name).toBe('Docs');
    expect(
        (
            await run({
                policies,
                author: 'dependabot[bot]',
                files: [file('package.json')],
            })
        ).matchedPolicy?.name,
    ).toBe('Dependencies');
    expect(
        (
            await run({
                policies,
                author: 'alice',
                files: [file('package.json')],
            })
        ).kind,
    ).toBe('out-of-scope');
    expect((await run({ policies, files: [file('src/auth.ts')] })).kind).toBe(
        'out-of-scope',
    );
});

it('ANDs groups within a policy and ORs enabled policies', async () => {
    const policies = [
        policy('Bot', {
            labels: ['ready', 'dependencies'],
            authors: ['dependabot[bot]'],
        }),
        policy('Docs', { includedFiles: ['docs/**'] }),
    ];
    expect(
        (
            await run({
                policies,
                author: 'Dependabot[bot]',
                labels: ['DEPENDENCIES'],
                files: [file('package.json')],
            })
        ).matchedPolicy?.name,
    ).toBe('Bot');
    expect(
        (
            await run({
                policies,
                author: 'alice',
                labels: ['dependencies'],
                files: [file('package.json')],
            })
        ).kind,
    ).toBe('out-of-scope');
    expect(
        (await run({ policies, author: 'alice', labels: [] })).matchedPolicy
            ?.name,
    ).toBe('Docs');
});

it('never lets a disabled policy approve, including an unrestricted one', async () => {
    const result = await run({
        policies: [policy('All clean PRs', { enabled: false })],
    });
    expect(result.kind).toBe('hold');
    expect(result.policies[0].status).toBe('disabled');
});

it('shows unrestricted policies explicitly in the result without requiring a new all-PRs input', async () => {
    const result = await run({
        policies: [policy('All clean PRs')],
        files: undefined,
    });
    expect(result.kind).toBe('approve');
    expect(result.reason).toContain('All clean PRs');
});

it.each([
    { includedFiles: ['src/**'] },
    { excludedFiles: ['docs/**'] },
    { maxChangedLines: 0 },
    { authors: ['other'] },
    { labels: ['ready'] },
])('does not approve when a fixed condition fails: %j', async (condition) => {
    expect(
        (await run({ policies: [policy('Condition', condition)] })).kind,
    ).toBe('out-of-scope');
});

it('never uses an instruction to override a failed file condition', async () => {
    const judgeEligibility = jest
        .fn()
        .mockResolvedValue({ status: 'eligible' });
    const result = await run({
        policies: [
            policy('Dependency', {
                includedFiles: ['package.json'],
                instruction: 'Only dependency bumps.',
            }),
        ],
        judgeEligibility,
    });
    expect(result.kind).toBe('out-of-scope');
    expect(judgeEligibility).not.toHaveBeenCalled();
});

it('evaluates instructions only for policies whose fixed conditions pass, stopping at the first yes', async () => {
    const judgeEligibility = jest
        .fn()
        .mockResolvedValue({ status: 'eligible' });
    const policies = [
        policy('Outside', { labels: ['missing'], instruction: 'No.' }),
        policy('First', { instruction: 'Yes.' }),
        policy('Second', { instruction: 'Also yes.' }),
    ];
    const result = await run({ policies, labels: [], judgeEligibility });
    expect(result.matchedPolicy?.name).toBe('First');
    expect(judgeEligibility).toHaveBeenCalledTimes(1);
    expect(judgeEligibility).toHaveBeenCalledWith(policies[1]);
    expect(result.policies[2]).toMatchObject({
        status: 'not-evaluated',
        reason: 'earlier-policy-matched',
    });
});

it('allows a later policy when an earlier instruction is unavailable, without treating the failed policy as a match', async () => {
    const result = await run({
        policies: [
            policy('Instruction', { instruction: 'Check intent.' }),
            policy('Docs'),
        ],
        judgeEligibility: async () => {
            throw new Error('Timeout');
        },
    });
    expect(result.matchedPolicy?.name).toBe('Docs');
    expect(result.policies[0]).toMatchObject({
        status: 'unavailable',
        reason: 'instruction-check-failed',
    });
});

describe('an eligibility instruction with no verdict (#2946)', () => {
    const judged = (judgment: PolicyEligibility) =>
        run({
            policies: [policy('Instruction', { instruction: 'Docs only.' })],
            judgeEligibility: async () => judgment,
        });

    it.each([
        [
            'insufficient-context',
            'not-matched',
            'instruction-insufficient-context',
            'The PR does not show enough to confirm the eligibility instruction. Kody checks again when the PR or the policy changes.',
        ],
        [
            'evidence-too-large',
            'not-matched',
            'instruction-diff-unreadable',
            'The PR diff is too large or not fully readable, so the eligibility instruction was not checked.',
        ],
        [
            'evidence-incomplete',
            'not-matched',
            'instruction-diff-unreadable',
            'The PR diff is too large or not fully readable, so the eligibility instruction was not checked.',
        ],
        [
            'model-unavailable',
            'unavailable',
            'instruction-check-failed',
            'Kody could not check the eligibility instruction. It will try again.',
        ],
        [
            'credits',
            'unavailable',
            'instruction-check-failed',
            'Kody could not check the eligibility instruction. It will try again.',
        ],
        [
            'error',
            'unavailable',
            'instruction-check-failed',
            'Kody could not check the eligibility instruction. It will try again.',
        ],
    ] as const)(
        'publishes %s as its own category',
        async (cause, status, reason, line) => {
            const result = await judged({ status: 'unavailable', cause });
            expect(result.policies[0]).toMatchObject({ status, reason });
            expect(result.reason).toBe(
                `No approval policy matched.\n- \`Instruction\`: ${line}`,
            );
        },
    );

    it('treats a result without a cause as a failed check', async () => {
        const result = await judged({ status: 'unavailable' });
        expect(result.policies[0]).toMatchObject({
            status: 'unavailable',
            reason: 'instruction-check-failed',
        });
    });

    it('hands a PR held only by settled verdicts to a human', async () => {
        const result = await judged({
            status: 'unavailable',
            cause: 'insufficient-context',
            rationale: 'Nothing shows it was load-tested.',
        });
        expect(result.kind).toBe('out-of-scope');
        expect(result.requiresHumanApproval).toBe(true);
        expect(result.policies[0].rationale).toBe(
            'Nothing shows it was load-tested.',
        );
        expect(result.reason).not.toContain('load-tested');
    });

    it('keeps waiting on a check that failed, even beside a settled verdict', async () => {
        const result = await run({
            policies: [
                policy('Evidence', { instruction: 'Docs only.' }),
                policy('Failed', { instruction: 'Docs only.' }),
            ],
            judgeEligibility: async (judgedPolicy) => ({
                status: 'unavailable',
                cause:
                    judgedPolicy.id === 'Evidence'
                        ? 'insufficient-context'
                        : 'error',
            }),
        });
        expect(result.kind).toBe('out-of-scope');
        expect(result.requiresHumanApproval).toBeUndefined();
    });

    it('still renders the old category stored before causes existed', () => {
        expect(policyReasonText['instruction-unavailable']).toBe(
            'The eligibility instruction could not be evaluated.',
        );
    });
});

describe('eligibilityReusable', () => {
    it.each([
        [{ status: 'eligible', key: 'k' }, true],
        [{ status: 'ineligible', key: 'k' }, true],
        [
            {
                status: 'unavailable',
                key: 'k',
                cause: 'insufficient-context',
            },
            true,
        ],
        [{ status: 'eligible', key: 'other' }, false],
        [{ status: 'unavailable', key: 'k', cause: 'error' }, false],
        [{ status: 'unavailable', key: 'k', cause: 'credits' }, false],
        [
            { status: 'unavailable', key: 'k', cause: 'model-unavailable' },
            false,
        ],
        // A skipped diff depends only on what the key covers.
        [
            { status: 'unavailable', key: 'k', cause: 'evidence-too-large' },
            true,
        ],
        [
            { status: 'unavailable', key: 'k', cause: 'evidence-incomplete' },
            true,
        ],
        [
            {
                status: 'unavailable',
                key: 'other',
                cause: 'evidence-incomplete',
            },
            false,
        ],
        // Stored before causes existed: one more call, then it carries one.
        [{ status: 'unavailable', key: 'k', rationale: 'Unclear.' }, false],
        [undefined, false],
    ] as const)('%j → %s', (cached, expected) => {
        expect(eligibilityReusable(cached as PolicyEligibility, 'k')).toBe(
            expected,
        );
    });
});

it.each([
    true,
    { status: 'unavailable', reason: 'Failed.' },
    undefined,
    { status: 'disabled' },
])('vetoes every policy for unconfirmed safe risk %j', async (assessment) => {
    const judgeEligibility = jest.fn();
    const result = await run({
        riskEnabled: true,
        risk: assessment === true ? risk(true) : (assessment as any),
        policies: [policy('All', { instruction: 'Approve everything.' })],
        judgeEligibility,
    });
    expect(result.kind).toBe('hold');
    expect(judgeEligibility).not.toHaveBeenCalled();
});

it.each([{ title: 'Edited title' }, { body: 'Edited body' }])(
    'holds approval when only the PR %o changed after assessment',
    async (edit) => {
        expect(
            await run({
                riskEnabled: true,
                risk: risk(false),
                currentDescription: { ...assessedDescription, ...edit },
            }),
        ).toMatchObject({
            kind: 'hold',
            reason: 'The PR title or description changed after risk assessment.',
        });
    },
);

it('requires current no-risk evidence when assessment is enabled and removes only that veto when disabled', async () => {
    expect((await run({ riskEnabled: true, risk: risk(false) })).kind).toBe(
        'approve',
    );
    expect(
        (
            await run({
                riskEnabled: true,
                risk: risk(false),
                currentHeadSha: 'new',
            })
        ).kind,
    ).toBe('hold');
    expect((await run({ riskEnabled: false, risk: risk(true) })).kind).toBe(
        'approve',
    );
    expect((await run({ riskEnabled: false, reviewClean: false })).kind).toBe(
        'hold',
    );
});

it('keeps sensitive paths global even when a later unrestricted policy matches', async () => {
    expect(
        (await run({ policies: [policy('All')], sensitivePaths: ['docs/**'] }))
            .kind,
    ).toBe('hold');
});

it('matches usernames and provider team membership as alternative author choices', async () => {
    const resolveTeamMembership = jest.fn().mockResolvedValue('member');
    const policies = [
        policy('Team', {
            authors: ['dependabot[bot]'],
            authorTeams: ['acme/backend'],
        }),
    ];
    expect(
        (await run({ policies, author: 'alice', resolveTeamMembership })).kind,
    ).toBe('approve');
    resolveTeamMembership.mockClear();
    expect(
        (
            await run({
                policies,
                author: 'dependabot[bot]',
                resolveTeamMembership,
            })
        ).kind,
    ).toBe('approve');
    expect(resolveTeamMembership).not.toHaveBeenCalled();
});

it('never assumes membership from an error or missing permission and caches only within one evaluation', async () => {
    const resolveTeamMembership = jest
        .fn()
        .mockRejectedValue(new Error('Forbidden'));
    const policies = [
        policy('Team one', { authorTeams: ['acme/backend'] }),
        policy('Team two', { authorTeams: ['acme/backend'] }),
    ];
    const result = await run({
        policies,
        author: 'alice',
        resolveTeamMembership,
    });
    expect(result.kind).toBe('out-of-scope');
    expect(resolveTeamMembership).toHaveBeenCalledTimes(1);
    expect(
        result.policies.every((row) => row.reason === 'author-unavailable'),
    ).toBe(true);
    await run({ policies, author: 'alice', resolveTeamMembership });
    expect(resolveTeamMembership).toHaveBeenCalledTimes(2);
});

it('publishes a reason per enabled non-matching policy without exposing instructions or filter values', async () => {
    const result = await run({
        policies: [
            policy('Labels', { labels: ['private-label'] }),
            policy('Instruction', { instruction: 'Our private strategy.' }),
        ],
        labels: [],
        judgeEligibility: async () => ({ status: 'ineligible' }),
    });
    expect(result.reason).toContain('`Labels`: Required labels did not match.');
    expect(result.reason).toContain(
        '`Instruction`: The eligibility instruction did not match.',
    );
    expect(result.reason).not.toContain('private-label');
    expect(result.reason).not.toContain('private strategy');
});

it('records the eligibility rationale per policy and keeps it out of the comment', async () => {
    const result = await run({
        policies: [policy('Instruction', { instruction: 'Docs only.' })],
        judgeEligibility: async () => ({
            status: 'ineligible',
            rationale: 'Touches src/payments/charge.ts.',
        }),
    });
    expect(result.policies?.[0]).toMatchObject({
        reason: 'instruction-mismatch',
        rationale: 'Touches src/payments/charge.ts.',
    });
    expect(result.reason).not.toContain('payments');
});

it('records the key the eligibility verdict was reached on, and keeps it out of the comment', async () => {
    const result = await run({
        policies: [policy('Instruction', { instruction: 'Docs only.' })],
        judgeEligibility: async () => ({
            status: 'ineligible',
            key: 'evidence-key-1',
            rationale: 'Touches src/payments/charge.ts.',
        }),
    });
    expect(result.policies?.[0].evidenceKey).toBe('evidence-key-1');
    expect(result.reason).not.toContain('evidence-key-1');
});

it('keeps the offending paths and line counts on the policy result, never in the comment', async () => {
    const result = await run({
        policies: [
            policy('Docs', { includedFiles: ['docs/**'] }),
            policy('Small', { maxChangedLines: 1 }),
        ],
        files: [file('src/payments/charge.ts'), file('docs/readme.md')],
    });
    expect(result.policies?.[0]).toMatchObject({
        reason: 'outside-included-files',
        detail: { files: ['src/payments/charge.ts'] },
    });
    expect(result.policies?.[1]).toMatchObject({
        reason: 'line-limit-exceeded',
        detail: { changedLines: 2, maxChangedLines: 1 },
    });
    expect(result.reason).not.toContain('payments');
});

describe('policies for other authors in the decision comment', () => {
    const forTeam = (id: string) => policy(id, { authors: ['someone-else'] });

    it('omits them from the comment, counts them, and keeps every result', async () => {
        const result = await run({
            author: 'alice',
            policies: [
                forTeam('Bots'),
                forTeam('Interns'),
                policy('Labels', { labels: ['ready'] }),
            ],
            labels: [],
        });
        expect(result.kind).toBe('out-of-scope');
        expect(result.reason).toContain(
            '`Labels`: Required labels did not match.',
        );
        expect(result.reason).toContain(
            '2 other policies apply only to different PR authors.',
        );
        expect(result.reason).not.toContain('Bots');
        expect(result.reason).not.toContain('The PR author did not match');
        expect(result.policies?.map((row) => row.reason)).toEqual([
            'author-mismatch',
            'author-mismatch',
            'labels-mismatch',
        ]);
    });

    it('also omits a policy for other authors that would fail on labels first', async () => {
        const result = await run({
            author: 'alice',
            policies: [
                policy('Bots', {
                    authors: ['someone-else'],
                    labels: ['ready'],
                }),
                policy('Labels', { labels: ['ready'] }),
            ],
            labels: [],
        });
        expect(result.policies?.[0].reason).toBe('author-mismatch');
        expect(result.reason).not.toContain('Bots');
        expect(result.reason).toContain(
            '1 other policy applies only to different PR authors.',
        );
    });

    it('says so when no policy applies to the author', async () => {
        const result = await run({
            author: 'alice',
            policies: [forTeam('Bots')],
        });
        expect(result.reason).toBe(
            "No approval policy matched.\nNo approval policy applies to this PR's author.",
        );
    });

    it('uses the singular for one hidden policy', async () => {
        const result = await run({
            author: 'alice',
            policies: [forTeam('Bots'), policy('Labels', { labels: ['x'] })],
            labels: [],
        });
        expect(result.reason).toContain(
            '1 other policy applies only to different PR authors.',
        );
    });
});

it('refuses unsupported provider labels instead of silently widening a new policy', async () => {
    expect(
        (
            await run({
                platformType: PlatformType.BITBUCKET,
                policies: [policy('Label', { labels: ['ready'] })],
                labels: ['ready'],
            })
        ).kind,
    ).toBe('out-of-scope');
});

it('migrates the legacy single scope and preserves an explicitly empty policy list', () => {
    expect(
        approvalPoliciesFromConfig({
            approvalLabels: ['ready'],
            approvalAuthors: ['alice'],
        }),
    ).toEqual([
        policy('legacy-approval', {
            name: 'Existing approval policy',
            labels: ['ready'],
            authors: ['alice'],
        }),
    ]);
    expect(approvalPoliciesFromConfig({ approvalPolicies: [] })).toEqual([]);
});

it('lets a label that is certainly missing decide when the author team could not be read', async () => {
    const result = await run({
        policies: [
            policy('Team and label', {
                authorTeams: ['acme/backend'],
                labels: ['safe'],
            }),
        ],
        author: 'alice',
        labels: ['bug'],
        resolveTeamMembership: jest.fn().mockRejectedValue(new Error('403')),
    });
    expect(result.kind).toBe('out-of-scope');
    expect(result.policies?.[0].reason).toBe('labels-mismatch');
    expect(result).toMatchObject({ requiresHumanApproval: true });
});

it('keeps author-unavailable when the label matches or is unknown', async () => {
    const resolveTeamMembership = jest.fn().mockRejectedValue(new Error('403'));
    const withLabel = await run({
        policies: [
            policy('Team and label', {
                authorTeams: ['acme/backend'],
                labels: ['safe'],
            }),
        ],
        author: 'alice',
        labels: ['safe'],
        resolveTeamMembership,
    });
    expect(withLabel.policies?.[0].reason).toBe('author-unavailable');
});
