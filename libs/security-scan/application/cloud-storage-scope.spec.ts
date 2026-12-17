import { CloudConnections } from './cloud-connections';
import {
    awsDeniedActions,
    awsPostureActions,
    guidedConfig,
    onboarding,
} from './cloud-onboarding';
import { googleStorageTemplate } from './google-storage-template';
import { declaredStorage, type Source } from '../domain/application-report';
import { declaredKinds, storageName } from '../domain/cloud-connection';
import { fakeCloudSigner } from '../test-support/fake-cloud-signer';

const id = 'c_' + 'b'.repeat(32);
const issuer = 'https://app.example.com/api/proxy/api/cloud-identity/' + id;
const uuid = '11223344-1234-4321-8923-112233445566';
const aws = (buckets: string[]) =>
    guidedConfig(
        {
            provider: 'aws',
            name: 'prod',
            accountId: '123456789012',
            region: 'us-east-1',
            buckets,
        },
        id,
    );

const frontend = process.env.API_FRONTEND_URL;
beforeAll(() => {
    process.env.API_FRONTEND_URL = 'https://app.example.com';
});
afterAll(() => {
    process.env.API_FRONTEND_URL = frontend;
});
afterEach(() => jest.restoreAllMocks());

describe('storage scope of a connection', () => {
    const policies = async (config: ReturnType<typeof aws>) =>
        ((await onboarding(id, issuer, config)) as any).template.Resources.Role
            .Properties.Policies as {
            PolicyName: string;
            PolicyDocument: { Statement: Record<string, unknown>[] };
        }[];
    const named = (list: Awaited<ReturnType<typeof policies>>, name: string) =>
        list.find((p) => p.PolicyName === name)?.PolicyDocument.Statement;

    it('grants AWS posture reads on the listed buckets only, with no listing', async () => {
        const list = await policies(aws(['app-data']));
        expect(named(list, 'Posture')).toEqual([
            {
                Effect: 'Allow',
                Action: awsPostureActions,
                Resource: ['arn:aws:s3:::app-data'],
            },
        ]);
        expect(JSON.stringify(list)).not.toContain('ListAllMyBuckets');
    });

    it('lists the account and reads bucket settings without a list, and denies every data read', async () => {
        const list = await policies(aws([]));
        expect(named(list, 'Posture')).toEqual([
            {
                Effect: 'Allow',
                Action: awsPostureActions,
                Resource: 'arn:aws:s3:::*',
            },
            {
                Effect: 'Allow',
                Action: [
                    's3:ListAllMyBuckets',
                    's3:GetAccountPublicAccessBlock',
                ],
                Resource: '*',
            },
        ]);
        expect(named(list, 'NoData')).toEqual([
            { Effect: 'Deny', Action: awsDeniedActions, Resource: '*' },
        ]);
        const allowed = JSON.stringify(
            list.flatMap((p) =>
                p.PolicyDocument.Statement.filter((s) => s.Effect === 'Allow'),
            ),
        );
        expect(allowed).not.toMatch(
            /GetObject|PutObject|Delete|"s3:ListBucket"|"\*"\]?,"Resource"/,
        );
        expect(list.map((p) => p.PolicyName)).toEqual(['Posture', 'NoData']);
    });

    it('grants threats and cost only when enabled, read-only', async () => {
        const config = guidedConfig(
            {
                provider: 'aws',
                name: 'prod',
                accountId: '123456789012',
                region: 'us-east-1',
                buckets: [],
                modules: { threats: true, cost: true },
            },
            id,
        );
        const list = await policies(config);
        expect(list.map((p) => p.PolicyName)).toEqual([
            'Posture',
            'NoData',
            'Threats',
            'Cost',
        ]);
        expect(named(list, 'Threats')?.[0].Action).toEqual([
            'securityhub:GetFindings',
            'guardduty:ListDetectors',
            'guardduty:ListFindings',
            'guardduty:GetFindings',
        ]);
        expect(named(list, 'Cost')?.[0].Action).toEqual([
            'ce:GetAnomalies',
            'ce:GetCostAndUsage',
        ]);
    });

    it('refuses threats and cost outside AWS, and unknown modules', () => {
        const gcp = (modules: object) =>
            guidedConfig(
                {
                    provider: 'gcp',
                    name: 'prod',
                    projectId: 'example-project',
                    projectNumber: '123',
                    buckets: [],
                    modules,
                },
                id,
            );
        expect(() => gcp({ threats: true })).toThrow();
        expect(() => gcp({ posture: true })).not.toThrow();
        expect(() =>
            guidedConfig(
                {
                    provider: 'aws',
                    name: 'prod',
                    accountId: '123456789012',
                    region: 'us-east-1',
                    buckets: [],
                    modules: { admin: true },
                },
                id,
            ),
        ).toThrow();
    });

    it('takes a Terraform source of up to five repositories with safe folders', () => {
        const withIac = (iac: object) =>
            guidedConfig(
                {
                    provider: 'aws',
                    name: 'prod',
                    accountId: '123456789012',
                    region: 'us-east-1',
                    buckets: [],
                    iac,
                },
                id,
            );
        expect(
            withIac({
                kind: 'terraform',
                repositories: [{ id: 'r1', path: 'infra/prod' }],
            }).iac,
        ).toEqual({
            kind: 'terraform',
            repositories: [{ id: 'r1', path: 'infra/prod' }],
        });
        expect(aws([]).iac).toEqual({ kind: 'none' });
        for (const bad of [
            { kind: 'terraform', repositories: [] },
            {
                kind: 'terraform',
                repositories: [{ id: 'r1', path: '../secrets' }],
            },
            { kind: 'terraform', repositories: [{ id: 'r1', path: '/etc' }] },
            {
                kind: 'terraform',
                repositories: Array.from({ length: 6 }, (_, i) => ({
                    id: 'r' + i,
                })),
            },
            { kind: 'pulumi' },
        ])
            expect(() => withIac(bad)).toThrow();
    });

    it('binds the Google role to the project without a list, to each bucket with one', async () => {
        const config = (buckets: string[]) =>
            guidedConfig(
                {
                    provider: 'gcp',
                    name: 'prod',
                    projectId: 'example-project',
                    projectNumber: '123',
                    buckets,
                },
                id,
            );
        await expect(
            onboarding(id, issuer, config([])).then((s: any) => s.zip),
        ).resolves.toBeTruthy();
        const project = googleStorageTemplate('p', 'pool', issuer, id, 'm', [])
            .resource as any;
        expect(project.google_project_iam_member.kodus.project).toBe('p');
        expect(project.google_storage_bucket_iam_member).toBeUndefined();
        const listed = googleStorageTemplate('p', 'pool', issuer, id, 'm', [
            'data',
        ]).resource as any;
        expect(listed.google_storage_bucket_iam_member.kodus.for_each).toBe(
            '${toset(["data"])}',
        );
        expect(listed.google_project_iam_member).toBeUndefined();
    });

    it('assigns the Azure role on the resource group without a list, on each account with one', async () => {
        const assignments = async (buckets: string[]) =>
            (
                (await onboarding(
                    id,
                    issuer,
                    guidedConfig(
                        {
                            provider: 'azure',
                            name: 'prod',
                            tenantId: uuid,
                            subscriptionId: uuid,
                            resourceGroup: 'rg',
                            buckets,
                        },
                        id,
                    ),
                )) as any
            ).template.resources.filter(
                (r: any) =>
                    r.type === 'Microsoft.Authorization/roleAssignments',
            );
        const group = await assignments([]);
        expect(group).toHaveLength(1);
        expect(group[0].scope).toBeUndefined();
        const listed = await assignments(['acct1', 'acct2']);
        expect(listed.map((r: any) => r.scope)).toEqual([
            'Microsoft.Storage/storageAccounts/acct1',
            'Microsoft.Storage/storageAccounts/acct2',
        ]);
    });

    it('reads only literal, valid names the repository declares, versioned first, up to 20', () => {
        const source = {
            resources: [
                { path: 'a.tf', kind: 'aws_s3_bucket', name: 'plain-bucket' },
                {
                    path: 'a.tf',
                    kind: 'aws_s3_bucket_versioning',
                    name: 'versioned-bucket',
                    versioning: 'Enabled',
                },
                { path: 'a.tf', kind: 'aws_s3_bucket', name: '${var.bucket}' },
                {
                    path: 'a.tf',
                    kind: 'google_storage_bucket',
                    name: 'other-cloud',
                },
                ...Array.from({ length: 30 }, (_, i) => ({
                    path: 'b.tf',
                    kind: 'aws_s3_bucket',
                    name: 'bulk-' + i,
                })),
            ],
        } as unknown as Source;
        const names = declaredStorage(
            [source],
            declaredKinds.aws,
            storageName.aws,
        );
        expect(names[0]).toBe('versioned-bucket');
        expect(names[1]).toBe('plain-bucket');
        expect(names).toHaveLength(20);
        expect(names).not.toContain('${var.bucket}');
        expect(names).not.toContain('other-cloud');
    });

    it('verifies a connection without a list by the provider accepting its identity', async () => {
        const signer = fakeCloudSigner();
        await signer.create(id);
        const entry = {
            id,
            identity: { signer: 'openbao-transit' },
            verified: false,
            createdAt: new Date(),
            config: guidedConfig(
                {
                    provider: 'gcp',
                    name: 'prod',
                    projectId: 'example-project',
                    projectNumber: '123',
                    buckets: [],
                },
                id,
            ),
        };
        const updateOne = jest.fn().mockResolvedValue({ matchedCount: 1 });
        const store = new CloudConnections(
            {
                collection: () => ({
                    findOne: async () => structuredClone(entry),
                    updateOne,
                }),
            } as never,
            signer,
        );
        const org = { organizationId: 'tenant', teamId: 'team' };
        const repo = {
            id: 'repo',
            platform: 'GITHUB',
            host: 'github.com',
            fullName: 'example/demo',
        };
        const exchange = jest
            .spyOn(global, 'fetch')
            .mockResolvedValueOnce(new Response('denied', { status: 400 }));
        expect(await store.test(org, repo as never, id)).toEqual({
            verified: false,
            observed: 0,
            total: 0,
            modules: { posture: false },
        });
        // Only what the test proved is saved; the connection stays pending.
        expect(updateOne).toHaveBeenCalledTimes(1);
        exchange.mockResolvedValueOnce(
            Response.json({ access_token: 'temporary' }),
        );
        expect(await store.test(org, repo as never, id)).toEqual({
            verified: true,
            observed: 0,
            total: 0,
            modules: { posture: true },
        });
        expect(updateOne).toHaveBeenCalledTimes(3);
        expect(exchange).toHaveBeenCalledTimes(2);
        expect(String(exchange.mock.calls[1][0])).toBe(
            'https://sts.googleapis.com/v1/token',
        );
    });
});
