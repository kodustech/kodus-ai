import { BitbucketService } from './bitbucket.service';

const org = { organizationId: 'org-1', teamId: 'team-1' };

const make = (impl: Record<string, unknown>) => {
    const service = Object.create(BitbucketService.prototype) as any;
    Object.defineProperty(service, 'getImplementation', { value: jest.fn().mockResolvedValue(impl) });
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
});
