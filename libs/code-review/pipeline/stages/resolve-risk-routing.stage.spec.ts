import { ResolveRiskRoutingStage } from './resolve-risk-routing.stage';

const configuration = {
    resolveReviewRouting: jest.fn(async (context) => context),
};
const stage = new ResolveRiskRoutingStage(configuration as any);
const agent = {
    id: 'agent',
    name: 'Risk check',
    enabled: true,
    runWhen: 'risk-found',
};

beforeEach(() => jest.clearAllMocks());

it('records why a conditional agent is skipped before file-based early exits, without routing work when off', async () => {
    const result = await stage.execute({
        codeReviewConfig: {
            riskAssessmentActive: false,
            customAgents: [agent],
        },
        riskAssessment: { status: 'disabled' },
    } as any);
    expect(result.customAgentRiskSkips).toEqual([
        { id: 'agent', reason: 'risk-disabled' },
    ]);
    expect(configuration.resolveReviewRouting).not.toHaveBeenCalled();
});

it('does not record a manual run as risk-skipped', async () => {
    const result = await stage.execute({
        codeReviewConfig: { customAgents: [{ ...agent, enabled: false }] },
        onlyCustomAgent: 'risk-check',
    } as any);
    expect(result.customAgentRiskSkips).toEqual([]);
});

it('resolves review routing after the assessment and preserves the shared result for agent selection', async () => {
    const context = {
        codeReviewConfig: { riskAssessmentActive: true, customAgents: [agent] },
        riskAssessment: { status: 'assessed', riskIdentified: true },
    } as any;
    const result = await stage.execute(context);
    expect(configuration.resolveReviewRouting).toHaveBeenCalledWith(context);
    expect(result.customAgentRiskSkips).toEqual([]);
    expect(result.riskAssessment).toEqual(context.riskAssessment);
});

it('enqueues a runtime risk_found trigger when risk is identified and runtimePolicy.mode is risk', async () => {
    const outbox = { create: jest.fn(async () => undefined) };
    const stageWithOutbox = new ResolveRiskRoutingStage(
        configuration as any,
        outbox as any,
    );
    await stageWithOutbox.execute({
        organizationAndTeamData: {
            organizationId: 'org-1',
            teamId: 'team-1',
        },
        repository: { id: 'repo-1', name: 'shop', fullName: 'acme/shop' },
        pullRequest: {
            number: 42,
            head: { sha: 'a'.repeat(40) },
            isDraft: false,
            tags: ['checkout'],
        },
        codeReviewConfig: {
            riskAssessmentActive: true,
            runtimeEnabled: true,
            runtimePolicy: { mode: 'risk' },
        },
        riskAssessment: { status: 'assessed', riskIdentified: true },
    } as any);

    expect(outbox.create).toHaveBeenCalledTimes(1);
    const created = outbox.create.mock.calls[0][0];
    expect(created.payload.event_name).toBe('runtime.pull_request.observed');
    expect(created.payload.payload).toMatchObject({
        organizationId: 'org-1',
        teamId: 'team-1',
        repository: { id: 'repo-1', name: 'shop', fullName: 'acme/shop' },
        prNumber: 42,
        event: 'risk_found',
        headSha: 'a'.repeat(40),
        labels: ['checkout'],
    });
});

it('does not enqueue a runtime trigger when risk is not found or runtimePolicy.mode is not risk', async () => {
    const outbox = { create: jest.fn(async () => undefined) };
    const stageWithOutbox = new ResolveRiskRoutingStage(
        configuration as any,
        outbox as any,
    );
    const base = {
        organizationAndTeamData: {
            organizationId: 'org-1',
            teamId: 'team-1',
        },
        repository: { id: 'repo-1', name: 'shop', fullName: 'acme/shop' },
        pullRequest: {
            number: 42,
            head: { sha: 'a'.repeat(40) },
        },
    };

    await stageWithOutbox.execute({
        ...base,
        codeReviewConfig: {
            riskAssessmentActive: true,
            runtimeEnabled: true,
            runtimePolicy: { mode: 'risk' },
        },
        riskAssessment: { status: 'assessed', riskIdentified: false },
    } as any);
    await stageWithOutbox.execute({
        ...base,
        codeReviewConfig: {
            riskAssessmentActive: true,
            runtimeEnabled: true,
            runtimePolicy: { mode: 'manual' },
        },
        riskAssessment: { status: 'assessed', riskIdentified: true },
    } as any);

    expect(outbox.create).not.toHaveBeenCalled();
});
