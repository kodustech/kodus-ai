import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';

import { GitConnectionCleanupService } from './git-connection-cleanup.service';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
    }),
}));

const connection = {
    organizationId: 'org-1',
    teamId: 'team-1',
    integrationId: 'conn-1',
    platform: PlatformType.GITLAB,
};

function make(deleteWebhook: jest.Mock) {
    const provider = { deleteWebhook };
    const factory = {
        getCodeManagementService: jest.fn().mockReturnValue(provider),
    };
    return {
        service: new GitConnectionCleanupService(factory as any),
        factory,
    };
}

describe('GitConnectionCleanupService', () => {
    it("asks the connection's own provider, naming the connection, and returns what it did", async () => {
        const results = [
            { kind: 'repository_hook', target: '1', outcome: 'removed' },
        ];
        const { service, factory } = make(jest.fn().mockResolvedValue(results));

        await expect(service.cleanup(connection)).resolves.toEqual(results);
        expect(factory.getCodeManagementService).toHaveBeenCalledWith(
            PlatformType.GITLAB,
        );
    });

    it('turns an unexpected provider failure into a retryable result for the connection', async () => {
        const { service } = make(
            jest.fn().mockRejectedValue(new Error('boom')),
        );

        await expect(service.cleanup(connection)).resolves.toEqual([
            expect.objectContaining({
                kind: 'connection',
                target: 'conn-1',
                outcome: 'transient_error',
            }),
        ]);
    });

    it('passes the connection id so a switched-off connection can still authenticate', async () => {
        const deleteWebhook = jest.fn().mockResolvedValue([]);
        const { service } = make(deleteWebhook);

        await service.cleanup(connection);

        expect(deleteWebhook).toHaveBeenCalledWith({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
                integrationId: 'conn-1',
            },
        });
    });
});
