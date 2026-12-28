import { BitbucketService } from './bitbucket.service';

const organizationAndTeamData = { organizationId: 'org-1', teamId: 'team-1' };
const params = {
    organizationAndTeamData,
    repository: { id: '42', name: 'ledger' },
    commentId: '88',
    pullRequestNumber: 5,
};
const stored = {
    login: 'dev',
    authorId: '1',
    body: 'b',
    pullRequestNumber: 5,
};

/** The facade without its constructor, over two fake implementations. */
const build = (getPlatformAuthDetails: jest.Mock) => {
    const service = Object.create(BitbucketService.prototype) as any;
    const cloud = { readComment: jest.fn().mockResolvedValue(stored) };
    const dataCenter = { readComment: jest.fn().mockResolvedValue(null) };
    const values = {
        logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
        integrationService: { getPlatformAuthDetails },
        bitbucketCloudService: cloud,
        bitbucketDataCenterService: dataCenter,
    };
    for (const [key, value] of Object.entries(values)) {
        Object.defineProperty(service, key, { value, writable: true });
    }
    return { service: service as BitbucketService, cloud, dataCenter };
};

describe('BitbucketService.readComment', () => {
    it('reads on Data Center when the stored auth names a host', async () => {
        const { service, cloud, dataCenter } = build(
            jest.fn().mockResolvedValue({ host: 'https://bb.example.test' }),
        );

        expect(await service.readComment(params as any)).toBeNull();
        expect(dataCenter.readComment).toHaveBeenCalledWith(params);
        expect(cloud.readComment).not.toHaveBeenCalled();
    });

    it('reads on Cloud when the stored auth has no host', async () => {
        const { service, cloud, dataCenter } = build(
            jest.fn().mockResolvedValue({ appPassword: 'p' }),
        );

        expect(await service.readComment(params as any)).toEqual(stored);
        expect(cloud.readComment).toHaveBeenCalledWith(params);
        expect(dataCenter.readComment).not.toHaveBeenCalled();
    });

    it('throws, reading on neither, when the stored auth lookup fails', async () => {
        const { service, cloud, dataCenter } = build(
            jest.fn().mockRejectedValue(new Error('db down')),
        );

        await expect(service.readComment(params as any)).rejects.toThrow(
            'db down',
        );
        expect(cloud.readComment).not.toHaveBeenCalled();
        expect(dataCenter.readComment).not.toHaveBeenCalled();
    });
});
