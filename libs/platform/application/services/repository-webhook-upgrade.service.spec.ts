import { IntegrationConfigKey } from '@libs/core/domain/enums/Integration-config-key.enum';
import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';

import { RepositoryWebhookUpgradeService } from './repository-webhook-upgrade.service';

jest.mock('@libs/core/log/logger', () => {
    const logger = {
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
    };
    return { createLogger: () => logger, logger };
});
const { logger } = jest.requireMock('@libs/core/log/logger') as {
    logger: Record<'log' | 'warn' | 'error' | 'debug', jest.Mock>;
};

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * A hook set up before Kodus subscribed to an event does not get it by
 * itself. The first review of each repository brings its hook up to date,
 * once in a long window, never in the way of the review.
 */
describe('RepositoryWebhookUpgradeService', () => {
    const organizationAndTeamData = {
        organizationId: 'org-1',
        teamId: 'team-1',
    };
    const stored = { id: 'r1', name: 'repo', workspaceId: 'ws' };

    let ensureRepositoryWebhooks: jest.Mock;
    let findIntegrationConfigFormatted: jest.Mock;
    let claim: jest.Mock;
    let release: jest.Mock;
    let service: RepositoryWebhookUpgradeService;

    beforeEach(() => {
        jest.clearAllMocks();
        ensureRepositoryWebhooks = jest.fn().mockResolvedValue({
            configured: ['r1'],
            failed: {},
            notAttempted: [],
        });
        findIntegrationConfigFormatted = jest
            .fn()
            .mockResolvedValue([{ id: 'other' }, stored]);
        release = jest.fn().mockResolvedValue(true);
        claim = jest.fn().mockResolvedValue({ release });
        service = new RepositoryWebhookUpgradeService(
            { ensureRepositoryWebhooks } as any,
            { findIntegrationConfigFormatted } as any,
            { claim } as any,
        );
    });

    const upgrade = (platformType = PlatformType.GITHUB) =>
        service.upgradeOnce({
            organizationAndTeamData,
            platformType,
            repositoryId: 'r1',
        });

    it.each([PlatformType.GITHUB, PlatformType.BITBUCKET])(
        'sets up the stored repository hook on %s once per window',
        async (platformType) => {
            await upgrade(platformType);

            expect(claim).toHaveBeenCalledWith(
                `REPOSITORY_HOOK_EVENTS:approval-recheck:${platformType}:org-1:r1`,
                THIRTY_DAYS_MS,
            );
            expect(findIntegrationConfigFormatted).toHaveBeenCalledWith(
                IntegrationConfigKey.REPOSITORIES,
                organizationAndTeamData,
            );
            expect(ensureRepositoryWebhooks).toHaveBeenCalledWith(
                { organizationAndTeamData, repositories: [stored] },
                platformType,
            );
            // The window stays taken: the next review skips the host call.
            expect(release).not.toHaveBeenCalled();
        },
    );

    it('does nothing within the window', async () => {
        claim.mockResolvedValue(null);

        await upgrade();

        expect(findIntegrationConfigFormatted).not.toHaveBeenCalled();
        expect(ensureRepositoryWebhooks).not.toHaveBeenCalled();
    });

    // Forgejo's `pull_request` event already covers label changes.
    it.each([
        PlatformType.GITLAB,
        PlatformType.AZURE_REPOS,
        PlatformType.FORGEJO,
    ])('leaves %s alone: its hook gained no event', async (platformType) => {
        await upgrade(platformType);

        expect(claim).not.toHaveBeenCalled();
        expect(ensureRepositoryWebhooks).not.toHaveBeenCalled();
    });

    it.each([
        [
            'rate-limited',
            {
                configured: [],
                failed: { r1: { kind: 'rate_limited', reason: 'later' } },
                notAttempted: [],
                rateLimited: { retryAfterMs: 1000 },
            },
        ],
        [
            'deferred',
            {
                configured: [],
                failed: {},
                notAttempted: ['r1'],
                deferred: { reason: 'busy' },
            },
        ],
    ])(
        'hands the window back when the host was %s, for the next review to retry',
        async (_name, result) => {
            ensureRepositoryWebhooks.mockResolvedValue(result);

            await upgrade();

            expect(release).toHaveBeenCalledTimes(1);
        },
    );

    it('keeps the window when the host refused: retrying every review would not help', async () => {
        ensureRepositoryWebhooks.mockResolvedValue({
            configured: [],
            failed: { r1: { kind: 'permission', reason: 'forbidden' } },
            notAttempted: [],
        });

        await upgrade();

        expect(release).not.toHaveBeenCalled();
    });

    it("logs why by kind, never the host's own words", async () => {
        ensureRepositoryWebhooks.mockResolvedValue({
            configured: [],
            failed: {
                r1: {
                    kind: 'permission',
                    reason: 'GitHub refused the webhook (HTTP 403): token ghp_secret lacks admin:repo_hook.',
                },
            },
            notAttempted: [],
        });

        await upgrade();

        expect(logger.log).toHaveBeenCalledTimes(1);
        expect(logger.log).toHaveBeenCalledWith({
            message:
                "Repository r1's webhook could not be brought up to date (permission)",
            context: 'RepositoryWebhookUpgradeService',
            metadata: {
                organizationId: 'org-1',
                teamId: 'team-1',
                platformType: PlatformType.GITHUB,
                repositoryId: 'r1',
                revision: 'approval-recheck',
                managedByApp: false,
                failureKind: 'permission',
                retryNextReview: false,
            },
        });
    });

    it('hands the window back and stays quiet when setting up fails', async () => {
        ensureRepositoryWebhooks.mockRejectedValue(new Error('network'));

        await expect(upgrade()).resolves.toBeUndefined();
        expect(release).toHaveBeenCalledTimes(1);
    });

    it('hands the window back when the repository is not in the stored selection', async () => {
        findIntegrationConfigFormatted.mockResolvedValue([{ id: 'other' }]);

        await upgrade();

        expect(ensureRepositoryWebhooks).not.toHaveBeenCalled();
        expect(release).toHaveBeenCalledTimes(1);
    });

    it('stays quiet when the window cannot be taken', async () => {
        claim.mockRejectedValue(new Error('database down'));

        await expect(upgrade()).resolves.toBeUndefined();
        expect(ensureRepositoryWebhooks).not.toHaveBeenCalled();
    });
});
