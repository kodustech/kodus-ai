import { PrRiskAssessmentService } from './pr-risk-assessment.service';
import {
    assessPrRisk,
    prRiskSnapshot,
} from '@libs/code-review/domain/risk/assess-pr-risk';

const logs: Array<{
    level: string;
    message: string;
    metadata?: Record<string, unknown>;
}> = [];
jest.mock('@libs/core/log/logger', () => ({
    createLogger: () =>
        Object.fromEntries(
            ['log', 'warn', 'error', 'debug'].map((level) => [
                level,
                (entry: { message: string; metadata?: object }) =>
                    logs.push({ level, ...entry } as any),
            ]),
        ),
}));
jest.mock('@libs/code-review/domain/risk/assess-pr-risk', () => ({
    ...jest.requireActual('@libs/code-review/domain/risk/assess-pr-risk'),
    assessPrRisk: jest.fn(),
}));

const files = [
    {
        filename: 'src/pay.ts',
        status: 'modified',
        additions: 1,
        deletions: 1,
        patch: '+charge()',
    },
];
const live = {
    head: { sha: 'head' },
    base: { sha: 'base' },
    user: { login: 'bob' },
};
const organizationAndTeamData = { organizationId: 'org', teamId: 'team' };
const repository = { id: 'repo', name: 'repo' };
const payments = {
    id: 'payments',
    name: 'Payments',
    enabled: true,
    instructions: 'Check charge changes.',
};
const management = {
    getFilesByPullRequestId: jest.fn(),
    getPullRequest: jest.fn(),
    getApprovalTeamMembership: jest.fn(),
};
const service = new PrRiskAssessmentService(
    management as any,
    { read: jest.fn() } as any,
    { findByKey: jest.fn() } as any,
    { isEnabled: async () => true },
    { gateKodusCreditsForSlot: async () => null } as any,
);
const assess = (riskCriteria: object[], lastExecution?: object) =>
    service.assess({
        organizationAndTeamData,
        repository,
        pullRequest: {
            ...live,
            number: 4,
            title: 'Charge',
            stats: { total_files: 1 },
        },
        codeReviewConfig: { riskAssessmentActive: true, riskCriteria },
        origin: 'webhook',
        lastExecution,
    } as any);

beforeEach(() => {
    jest.resetAllMocks();
    logs.length = 0;
    management.getFilesByPullRequestId.mockResolvedValue(files);
    management.getPullRequest.mockResolvedValue(live);
    management.getApprovalTeamMembership.mockResolvedValue('not-member');
    jest.mocked(assessPrRisk).mockImplementation(async (input) => ({
        status: 'assessed',
        riskIdentified: false,
        reason: 'Looks safe.',
        snapshot: prRiskSnapshot(input),
    }));
});

it('leaves out a rule for other authors, judged on the live PR author', async () => {
    await assess([{ ...payments, authors: ['alice'] }]);
    expect(jest.mocked(assessPrRisk).mock.calls[0][0].authorScope).toEqual({
        outOfScope: ['payments'],
        unverified: [],
    });
});

it('reads team membership through the provider, once per team', async () => {
    management.getApprovalTeamMembership.mockResolvedValue('member');
    await assess([
        { ...payments, authorTeams: ['acme/payments'] },
        { ...payments, id: 'refunds', authorTeams: ['acme/payments'] },
    ]);
    expect(management.getApprovalTeamMembership).toHaveBeenCalledTimes(1);
    expect(management.getApprovalTeamMembership).toHaveBeenCalledWith({
        organizationAndTeamData,
        repository,
        team: 'acme/payments',
        author: 'bob',
    });
    expect(jest.mocked(assessPrRisk).mock.calls[0][0].authorScope).toEqual({
        outOfScope: [],
        unverified: [],
    });
});

it('logs which rules the author left out or could not verify, without the login', async () => {
    management.getApprovalTeamMembership.mockResolvedValue('unavailable');
    await assess([
        { ...payments, authors: ['alice'] },
        { ...payments, id: 'refunds', authorTeams: ['acme/payments'] },
    ]);
    const line = logs.find(
        (entry) => entry.message === 'Risk rules scoped by PR author',
    );
    expect(line).toEqual({
        level: 'warn',
        message: 'Risk rules scoped by PR author',
        context: 'PrRiskAssessmentService',
        metadata: {
            organizationId: 'org',
            teamId: 'team',
            repositoryId: 'repo',
            prNumber: 4,
            origin: 'webhook',
            outOfScopeRuleIds: ['payments'],
            unverifiedRuleIds: ['refunds'],
            authorKnown: true,
            teamLookups: 1,
        },
    });
    expect(JSON.stringify(logs)).not.toContain('bob');
});

it('does no team lookup and logs nothing when no rule names an author', async () => {
    await assess([payments]);
    expect(management.getApprovalTeamMembership).not.toHaveBeenCalled();
    expect(
        logs.some(
            (entry) => entry.message === 'Risk rules scoped by PR author',
        ),
    ).toBe(false);
    expect(jest.mocked(assessPrRisk).mock.calls[0][0].authorScope).toEqual({
        outOfScope: [],
        unverified: [],
    });
});

it('reuses the stored assessment of the same PR, rules and author scope', async () => {
    const criteria = [{ ...payments, authors: ['alice'] }];
    await assess(criteria);
    const stored = await jest.mocked(assessPrRisk).mock.results[0].value;
    jest.mocked(assessPrRisk).mockClear();
    const { assessment } = await assess(criteria, {
        riskAssessment: stored,
    });
    expect(assessment).toBe(stored);
    expect(assessPrRisk).not.toHaveBeenCalled();
});
