import { NotFoundException } from '@nestjs/common';

jest.mock('@libs/ee/configs/environment', () => ({
    environment: { API_CLOUD_MODE: false },
}));

import { PreviewPrSummaryUseCase } from './preview-pr-summary.use-case';

function setup(
    selections: Array<{ connection: string; repositories: object[] }>,
) {
    const comments = { generateSummaryPR: jest.fn(async () => 'summary') };
    const parameters = { findByKey: jest.fn(async () => null) };
    const provider = {
        getPullRequestByNumber: jest.fn(async () => ({ number: 7 })),
        getFilesByPullRequestId: jest.fn(async () => [
            { filename: 'a.ts', patch: 'diff', status: 'modified' },
        ]),
        getTypeIntegration: jest.fn(async () => 'GITHUB'),
    };
    const selection = {
        findAllOfTeamByConfigKey: jest.fn(async () =>
            selections.map((entry) => ({
                integration: { uuid: entry.connection },
                configValue: entry.repositories,
            })),
        ),
    };
    const useCase = new PreviewPrSummaryUseCase(
        comments as any,
        parameters as any,
        provider as any,
        selection as any,
    );
    return { comments, provider, useCase };
}

const body = (repository: Record<string, unknown>) =>
    ({
        organizationId: 'org',
        teamId: 'team',
        prNumber: '7',
        repository,
        behaviourForExistingDescription: 'replace',
        customInstructions: '',
    }) as any;

describe('the repository a PR summary preview reads', () => {
    it('is the one selected with the id, on its connection, whatever else the request says about it', async () => {
        const { comments, provider, useCase } = setup([
            { connection: 'conn-1', repositories: [{ id: 'x', name: 'a' }] },
            { connection: 'conn-2', repositories: [{ id: '10', name: 'web' }] },
        ]);

        await expect(
            useCase.execute(
                body({
                    id: '10',
                    name: 'another',
                    owner: 'elsewhere',
                    fullName: 'elsewhere/another',
                }),
            ),
        ).resolves.toBe('summary');

        const expected = {
            organizationAndTeamData: {
                organizationId: 'org',
                teamId: 'team',
                integrationId: 'conn-2',
            },
            repository: { id: '10', name: 'web' },
            prNumber: 7,
        };
        expect(provider.getPullRequestByNumber).toHaveBeenCalledWith(expected);
        expect(provider.getFilesByPullRequestId).toHaveBeenCalledWith(expected);
        expect((comments.generateSummaryPR.mock.calls[0] as any[])[1]).toEqual({
            id: '10',
            name: 'web',
        });
    });

    it('answers not found, without a provider call, for a repository the workspace did not select', async () => {
        const { comments, provider, useCase } = setup([
            { connection: 'conn-1', repositories: [{ id: '10', name: 'web' }] },
        ]);

        await expect(
            useCase.execute(body({ id: '11', name: 'web' })),
        ).rejects.toBeInstanceOf(NotFoundException);

        expect(provider.getPullRequestByNumber).not.toHaveBeenCalled();
        expect(provider.getFilesByPullRequestId).not.toHaveBeenCalled();
        expect(comments.generateSummaryPR).not.toHaveBeenCalled();
    });
});
