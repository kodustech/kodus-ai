jest.mock('node:fs/promises', () => ({
    ...jest.requireActual('node:fs/promises'),
    readFile: jest.fn(),
}));
import * as fs from 'node:fs/promises';
import { CloudConnections, resolveCloud } from './cloud-connections';
import { readStorage } from './cloud-read';
import { inventory, compareBuckets } from '../domain/application-report';
import type { CloudConnection } from '../domain/cloud-connection';
import { ForbiddenException } from '@nestjs/common';

const org = { organizationId: 'tenant', teamId: 'team' };
const repo = {
    id: 'repo',
    platform: 'GITHUB',
    host: 'github.com',
    fullName: 'example/demo',
    revision: 'sha',
};
const uuid = '11223344-1234-4321-8923-112233445566';
const shared = {
    name: 'production',
    id: 'c_' + 'a'.repeat(32),
    externalId: 'private',
    buckets: ['example'],
};
const google: CloudConnection = {
    ...shared,
    provider: 'gcp',
    projectNumber: '123',
    audience:
        '//iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/demo/providers/example',
};
const azure: CloudConnection = {
    ...shared,
    provider: 'azure',
    tenantId: uuid,
    clientId: uuid,
    subscriptionId: uuid,
    resourceGroup: 'demo',
};
afterEach(() => {
    jest.restoreAllMocks();
});
it('binds lookup to the full repository and refuses disconnected profiles', async () => {
    const findOne = jest.fn().mockResolvedValue(null);
    const store = new CloudConnections({
        collection: () => ({ findOne }),
    } as never);
    await expect(
        resolveCloud(shared.id, org, repo, 'owner', store),
    ).rejects.toThrow(ForbiddenException);
    expect(findOne).toHaveBeenCalledWith({
        ...org,
        platform: 'GITHUB',
        host: 'github.com',
        repositoryId: 'repo',
        id: shared.id,
    });
    await expect(
        resolveCloud(shared.id, org, repo, undefined, store),
    ).rejects.toThrow();
    await expect(
        resolveCloud(shared.id + ',' + shared.id, org, repo, 'owner', store),
    ).rejects.toThrow();
    expect(findOne).toHaveBeenCalledTimes(1);
});
it('rejects credentials in connection inputs', async () => {
    const store = new CloudConnections({} as never);
    await expect(
        store.connect(org, repo, {
            provider: 'aws',
            name: 'demo',
            roleArn: 'arn:aws:iam::123456789012:role/demo',
            region: 'us-east-1',
            buckets: ['example'],
            secret: 'private',
        }),
    ).rejects.toThrow();
});
it.each([
    [
        google,
        { projectNumber: '123', versioning: { enabled: true } },
        'Enabled',
        'storage.googleapis.com',
    ],
    [
        google,
        { projectNumber: '321', versioning: { enabled: true } },
        'unknown',
        'storage.googleapis.com',
    ],
    [
        azure,
        { properties: { isVersioningEnabled: false } },
        'Disabled',
        'management.azure.com',
    ],
    [azure, { properties: {} }, 'unknown', 'management.azure.com'],
] as const)(
    'reads only explicit storage metadata %#',
    async (profile, response, state, host) => {
        jest.mocked(fs.readFile).mockResolvedValue('assertion');
        const request = jest
            .spyOn(global, 'fetch')
            .mockResolvedValueOnce(Response.json({ access_token: 'temporary' }))
            .mockResolvedValueOnce(Response.json(response));
        expect(await readStorage(profile)).toEqual(
            new Map([['example', state]]),
        );
        expect(request).toHaveBeenCalledTimes(2);
        expect(new URL(String(request.mock.calls[1][0])).host).toBe(host);
        expect(request.mock.calls[1][1]).toMatchObject({
            redirect: 'error',
            headers: { Authorization: 'Bearer temporary' },
        });
    },
);
it('never compares identically named storage across clouds', () => {
    const source = inventory(
        repo,
        new Map([
            [
                'main.tf',
                `
resource "google_storage_bucket" "google" {
 name = "example"
 versioning { enabled = true }
}
resource "azurerm_storage_account" "azure" {
 name = "example"
 blob_properties { versioning_enabled = false }
}
`,
            ],
        ]),
        new Map(),
    );
    const observations = new Map([['example', 'Enabled']]);
    expect(
        compareBuckets([source], observations, 'google_storage_bucket')[0]
            .status,
    ).toBe('match');
    expect(
        compareBuckets([source], observations, 'azurerm_storage_account')[0]
            .status,
    ).toBe('drift');
    expect(
        compareBuckets([source], observations, 'aws_s3_bucket_versioning')[0]
            .status,
    ).toBe('unknown');
});
