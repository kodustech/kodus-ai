import { AstGraphStatus } from '@libs/code-review/infrastructure/adapters/repositories/schemas/repository.model';

import { AgentReviewStage } from './agent-review.stage';

jest.mock('@libs/llm/managed-slot', () => {
    const actual = jest.requireActual('@libs/llm/managed-slot');
    return { ...actual, hasManagedModelKey: jest.fn(() => false) };
});

describe('AgentReviewStage — the code graph a review reads', () => {
    it("reads the record of the reviewing team's connection only", async () => {
        const repositoryService = {
            findForConnection: jest.fn().mockResolvedValue({
                uuid: 'record-1',
                astGraphStatus: AstGraphStatus.READY,
            }),
        };
        const graphContext = {
            generateContext: jest.fn().mockResolvedValue('graph'),
            generateContextLegacy: jest.fn(),
        };
        const stage = new AgentReviewStage(
            {} as any,
            repositoryService as any,
            { execute: jest.fn() } as any,
            { runLLMInSpan: jest.fn() } as any,
            graphContext as any,
            { isEnabled: jest.fn().mockResolvedValue(false) } as any,
            { getReleaseTrack: jest.fn().mockResolvedValue('stable') } as any,
            {
                getRepositories: jest.fn().mockResolvedValue([]),
                getCloneParams: jest.fn().mockResolvedValue(null),
            } as any,
        );

        const result = await (stage as any).buildCallGraph({
            platformType: 'FORGEJO',
            repository: { id: 1, defaultBranch: 'main' },
            organizationAndTeamData: {
                organizationId: 'org-b',
                teamId: 'team-b',
                integrationId: 'connection-b',
            },
            changedFiles: [],
            sandboxHandle: { run: jest.fn(), baseBranch: 'main' },
            pullRequest: { number: 3 },
        });

        expect(repositoryService.findForConnection).toHaveBeenCalledWith({
            platform: 'FORGEJO',
            externalId: '1',
            teamId: 'team-b',
            integrationId: 'connection-b',
        });
        expect(graphContext.generateContext).toHaveBeenCalledWith(
            expect.anything(),
            [],
            'record-1',
            'main',
        );
        expect(result).toEqual({ callGraph: 'graph', failed: false });
    });
});
