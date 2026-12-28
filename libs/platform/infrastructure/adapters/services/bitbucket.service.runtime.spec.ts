import { BitbucketService } from './bitbucket.service';

const org = { organizationId: 'org-1', teamId: 'team-1' };

const make = (impl: Record<string, unknown>) => {
    const service = Object.create(BitbucketService.prototype) as any;
    Object.defineProperty(service, 'getRuntimeImplementation', { value: jest.fn().mockResolvedValue(impl) });
    return service as BitbucketService;
};

describe('BitbucketService Kody Runtime forwarding', () => {
    it('forwards each Runtime method to the connection implementation', async () => {
        const impl = {
            streamRepositoryArchive: jest.fn().mockResolvedValue({ status: 404 }),
            repositorySourceApiHost: jest.fn().mockResolvedValue('api.bitbucket.org'),
            getDefaultBranchHead: jest.fn().mockResolvedValue({ branch: 'main', sha: 'c'.repeat(40) }),
            getFileContentAtRef: jest.fn().mockResolvedValue('text'),
        };
        const service = make(impl);
        const repository = { id: '1', name: 'app' };
        expect(await service.streamRepositoryArchive({ organizationAndTeamData: org, repository, sha: 'c'.repeat(40) })).toEqual({ status: 404 });
        expect(await service.repositorySourceApiHost(org)).toBe('api.bitbucket.org');
        expect(await service.getDefaultBranchHead({ organizationAndTeamData: org, repository })).toEqual({ branch: 'main', sha: 'c'.repeat(40) });
        expect(await service.getFileContentAtRef({ organizationAndTeamData: org, repository, path: 'a', ref: 'c'.repeat(40), maxBytes: 1 })).toBe('text');
        expect(impl.getFileContentAtRef).toHaveBeenCalledWith(expect.objectContaining({ path: 'a' }));
    });

    it('answers unsupported when the implementation lacks a method', async () => {
        const service = make({});
        await expect(service.streamRepositoryArchive({ organizationAndTeamData: org, repository: { id: '1', name: 'a' }, sha: 'c'.repeat(40) })).rejects.toMatchObject({ reason: 'unsupported_auth' });
        await expect(service.repositorySourceApiHost(org)).rejects.toMatchObject({ reason: 'unsupported_auth' });
        expect(await service.getDefaultBranchHead({ organizationAndTeamData: org, repository: { id: '1', name: 'a' } })).toBeUndefined();
    });

    it('a failed connection lookup is thrown, never routed to Cloud as a guess', async () => {
        const service = Object.create(BitbucketService.prototype) as any;
        const cloud = { streamRepositoryArchive: jest.fn().mockResolvedValue({ status: 404 }), repositorySourceApiHost: jest.fn() };
        Object.assign(service, {
            integrationService: { getPlatformAuthDetails: jest.fn().mockRejectedValue(new Error('database unavailable')) },
            bitbucketCloudService: cloud,
            bitbucketDataCenterService: {},
        });
        await expect(service.streamRepositoryArchive({ organizationAndTeamData: org, repository: { id: '1', name: 'a' }, sha: 'c'.repeat(40) })).rejects.toThrow('database unavailable');
        await expect(service.repositorySourceApiHost(org)).rejects.toThrow('database unavailable');
        expect(cloud.streamRepositoryArchive).not.toHaveBeenCalled();
        expect(cloud.repositorySourceApiHost).not.toHaveBeenCalled();
    });

    it('a stored host routes to Data Center, none to Cloud', async () => {
        const service = Object.create(BitbucketService.prototype) as any;
        const dc = { repositorySourceApiHost: jest.fn().mockResolvedValue('bitbucket.example.test') };
        const cloud = { repositorySourceApiHost: jest.fn().mockResolvedValue('api.bitbucket.org') };
        const getPlatformAuthDetails = jest.fn().mockResolvedValueOnce({ host: 'https://bitbucket.example.test' }).mockResolvedValueOnce({});
        Object.assign(service, { integrationService: { getPlatformAuthDetails }, bitbucketCloudService: cloud, bitbucketDataCenterService: dc });
        expect(await service.repositorySourceApiHost(org)).toBe('bitbucket.example.test');
        expect(await service.repositorySourceApiHost(org)).toBe('api.bitbucket.org');
    });
});
