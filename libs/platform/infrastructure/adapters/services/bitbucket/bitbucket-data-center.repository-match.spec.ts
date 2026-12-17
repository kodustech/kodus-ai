jest.mock(
    '../../../../../ee/configs/environment/environment',
    () => ({ environment: {} }),
    { virtual: true },
);

import {
    BitbucketDataCenterService,
    findConfiguredRepository,
} from './bitbucket-data-center.service';

const organizationAndTeamData = { organizationId: 'org-1', teamId: 'team-1' };

// One slug in two projects: only the id tells them apart.
const configured = [
    { id: '1', name: 'api', workspaceId: 'PAY' },
    { id: '2', name: 'api', workspaceId: 'SHIP' },
    { id: '3', name: 'web', workspaceId: 'SHIP' },
] as any[];

describe('findConfiguredRepository', () => {
    it('matches by id, whatever the name says', () => {
        expect(
            findConfiguredRepository(configured, { id: '2', name: 'api' }),
        ).toBe(configured[1]);
        expect(
            findConfiguredRepository(configured, { id: 2, name: 'api' }),
        ).toBe(configured[1]);
    });

    it('does not fall back to the name when the id matches nothing', () => {
        expect(
            findConfiguredRepository(configured, { id: '9', name: 'api' }),
        ).toBeNull();
    });

    it('uses the name only without an id, and only when one repository has it', () => {
        expect(findConfiguredRepository(configured, { name: 'web' })).toBe(
            configured[2],
        );
        expect(
            findConfiguredRepository(configured, { name: 'api' }),
        ).toBeNull();
    });
    it('reads a name sent as the id by the name rule (the MCP PR tools do this)', () => {
        expect(
            findConfiguredRepository(configured, { id: 'web', name: 'web' }),
        ).toBe(configured[2]);
        expect(
            findConfiguredRepository(configured, { id: 'api', name: 'api' }),
        ).toBeNull();
    });
});

describe('BitbucketDataCenterService.getPullRequest', () => {
    it('reads the PR of the repository with the asked id, not the first with its slug', async () => {
        const get = jest.fn().mockResolvedValue({
            data: {
                id: 7,
                state: 'OPEN',
                toRef: { repository: { id: 2, slug: 'api' } },
                fromRef: { repository: { id: 2, slug: 'api' } },
            },
        });
        const service = new BitbucketDataCenterService(
            {} as any,
            {} as any,
            {} as any,
            { get: jest.fn() } as any,
        );
        jest.spyOn(service as any, 'getAuthDetails').mockResolvedValue({});
        jest.spyOn(service as any, 'getAxiosInstance').mockReturnValue({ get });
        (service as any).integrationConfigService = {
            findOne: jest.fn().mockResolvedValue({ configValue: configured }),
        };
        (service as any).logger = {
            log: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
        };

        await service.getPullRequest({
            organizationAndTeamData,
            repository: { id: '2', name: 'api' },
            prNumber: 7,
        });

        expect(get).toHaveBeenCalledTimes(1);
        expect(get.mock.calls[0][0]).toBe(
            '/projects/SHIP/repos/api/pull-requests/7',
        );
    });
});
