import { createPublicKey, verify } from 'node:crypto';
import {
    STSClient,
    AssumeRoleWithWebIdentityCommand,
} from '@aws-sdk/client-sts';
import { S3Client } from '@aws-sdk/client-s3';
import mongoose from 'mongoose';
import {
    CloudConnections,
    resolveCloud,
} from '../application/cloud-connections';
import { resolveMongoTestGate } from '../../../test/integration/mongo-test-uri';
const gate = resolveMongoTestGate('kodus_test', false);
(gate.shouldSkip ? it.skip : it)(
    'isolates plugin bindings and revokes saved selections before execution',
    async () => {
        const db = await mongoose
            .createConnection(gate.mongoUri, {
                dbName: 'security_cloud_connections_it',
                serverSelectionTimeoutMS: 5000,
            })
            .asPromise();
        const scope = {
            organizationId: 'test-' + crypto.randomUUID(),
            teamId: 'one',
        };
        const repo = { id: '1', host: 'github.com', platform: 'GITHUB' };
        try {
            const store = new CloudConnections(db);
            const config = {
                provider: 'aws',
                region: 'us-east-1',
                roleArn: 'arn:aws:iam::123456789012:role/demo',
                name: 'QA',
                buckets: ['demo'],
            };
            const result = await store.connect(scope, repo, config);
            expect(await store.list(scope, repo)).toEqual([
                { id: result.id, provider: 'aws', name: 'QA', count: 1 },
            ]);
            expect(await store.setup(scope, repo, result.id)).toEqual(result);
            expect(await store.list({ ...scope, teamId: 'two' }, repo)).toEqual(
                [],
            );
            expect(
                await store.list(scope, { ...repo, host: 'example.com' }),
            ).toEqual([]);
            await expect(
                store.disconnect(
                    { ...scope, organizationId: 'other' },
                    repo,
                    result.id,
                ),
            ).rejects.toThrow();
            expect(
                await resolveCloud(result.id, scope, repo, 'owner', store),
            ).toMatchObject([config]);
            await store.disconnect(scope, repo, result.id);
            await expect(
                resolveCloud(result.id, scope, repo, 'owner', store),
            ).rejects.toThrow();
        } finally {
            await db
                .collection('deep_scan_cloud_connections')
                .deleteMany(scope);
            await db.close();
        }
    },
    20000,
);

(gate.shouldSkip ? it.skip : it)(
    'verifies federated storage access before enabling scans for each provider',
    async () => {
        const scope = { organizationId: crypto.randomUUID(), teamId: 'qa' };
        const repo = { id: '1', host: 'github.com', platform: 'GITHUB' };
        const db = await mongoose
            .createConnection(gate.mongoUri, {
                dbName: 'security_cloud_connections_it',
            })
            .asPromise();
        const env = process.env;
        try {
            process.env = {
                ...env,
                API_FRONTEND_URL: 'https://dashboard.example.com',
                API_CRYPTO_KEY: 'aa'.repeat(32),
            };
            const store = new CloudConnections(db);
            const base = { name: 'Test', buckets: ['demostore'] };
            const projectNumber = '1234567890';
            const google = await store.prepare(scope, repo, {
                ...base,
                provider: 'gcp',
                projectId: 'example-qa',
                projectNumber,
                buckets: ['demostore', 'second'],
            });
            const { id } = google;
            const { issuer, jwk } = await store.publicIdentity(id);
            expect(jwk).not.toHaveProperty('d');
            expect(JSON.stringify(google)).not.toContain('PRIVATE KEY');
            const resolve = () => store.resolve(scope, repo, id);
            await expect(resolve()).rejects.toThrow(/Verify/);
            let partial = true;
            let token = '';
            const http = jest
                .spyOn(global, 'fetch')
                .mockImplementation(async (url, options) => {
                    if (String(url) === 'https://sts.googleapis.com/v1/token') {
                        token = JSON.parse(String(options?.body)).subjectToken;
                        return Response.json({ access_token: 'mock' });
                    }
                    if (partial && String(url).includes('/second?'))
                        return new Response(null, { status: 403 });
                    return Response.json({
                        projectNumber,
                        versioning: { enabled: false },
                    });
                });
            expect(await store.test(scope, repo, id)).toEqual({
                observed: 1,
                total: 2,
            });
            await expect(resolve()).rejects.toThrow(/Verify/);
            const [header, body, signature] = token.split('.');
            const claims = JSON.parse(
                Buffer.from(body, 'base64url').toString(),
            );
            expect(claims).toMatchObject({
                iss: issuer,
                sub: id,
                aud: expect.stringContaining(
                    'https://iam.googleapis.com/projects/' +
                        projectNumber +
                        '/',
                ),
            });
            expect(claims.exp - claims.iat).toBe(300);
            expect(
                verify(
                    'RSA-SHA256',
                    Buffer.from(header + '.' + body),
                    createPublicKey({ format: 'jwk', key: jwk }),
                    Buffer.from(signature, 'base64url'),
                ),
            ).toBe(true);
            partial = false;
            expect(await store.test(scope, repo, id)).toEqual({
                observed: 2,
                total: 2,
            });
            await expect(resolve()).resolves.toMatchObject({ provider: 'gcp' });
            await store.disconnect(scope, repo, id);
            await expect(store.publicIdentity(id)).rejects.toThrow();

            const azure = await store.prepare(scope, repo, {
                ...base,
                provider: 'azure',
                tenantId: crypto.randomUUID(),
                subscriptionId: crypto.randomUUID(),
                resourceGroup: 'demo',
            });
            await expect(store.test(scope, repo, azure.id)).rejects.toThrow(
                /client ID/,
            );
            const clientId = crypto.randomUUID();
            http.mockResolvedValueOnce(
                Response.json({ access_token: 'azure' }),
            ).mockResolvedValueOnce(
                Response.json({ properties: { isVersioningEnabled: true } }),
            );
            expect(await store.test(scope, repo, azure.id, clientId)).toEqual({
                observed: 1,
                total: 1,
            });
            await expect(
                store.resolve(scope, repo, azure.id),
            ).resolves.toMatchObject({ clientId });
            const aws = await store.prepare(scope, repo, {
                ...base,
                provider: 'aws',
                accountId: '123456789012',
                region: 'us-east-1',
            });
            const sts = jest
                .spyOn(STSClient.prototype, 'send')
                .mockImplementation(async () => ({
                    Credentials: {
                        AccessKeyId: 'mock',
                        SecretAccessKey: 'mock',
                        SessionToken: 'mock',
                    },
                }));
            jest.spyOn(S3Client.prototype, 'send').mockImplementation(
                async () => ({ Status: 'Enabled' }),
            );
            expect(await store.test(scope, repo, aws.id)).toEqual({
                observed: 1,
                total: 1,
            });
            expect(sts.mock.calls[0][0]).toBeInstanceOf(
                AssumeRoleWithWebIdentityCommand,
            );
            expect(JSON.stringify(aws)).toContain('arn:aws:s3:::demostore');
            expect(
                (await store.list(scope, repo)).every((item) => item.verified),
            ).toBe(true);
        } finally {
            jest.restoreAllMocks();
            process.env = env;
            await db
                .collection('deep_scan_cloud_connections')
                .deleteMany(scope);
            await db.close();
        }
    },
    30000,
);
