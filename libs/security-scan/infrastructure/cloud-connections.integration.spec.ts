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
