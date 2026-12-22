import { createPublicKey, verify } from 'node:crypto';
import {
    STSClient,
    AssumeRoleWithWebIdentityCommand,
} from '@aws-sdk/client-sts';
import { S3Client } from '@aws-sdk/client-s3';
import { SecurityHubClient } from '@aws-sdk/client-securityhub';
import { GuardDutyClient } from '@aws-sdk/client-guardduty';
import mongoose from 'mongoose';
import {
    CloudConnections,
    PENDING_TTL_MS,
    resolveCloud,
} from '../application/cloud-connections';
import { resolveMongoTestGate } from '../../../test/integration/mongo-test-uri';
import { fakeCloudSigner } from '../test-support/fake-cloud-signer';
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
        const env = process.env;
        try {
            process.env = {
                ...env,
                API_FRONTEND_URL: 'https://dashboard.example.com',
            };
            const signer = fakeCloudSigner();
            const store = new CloudConnections(db, signer);
            const result = await store.prepare(scope, {
                provider: 'aws',
                region: 'us-east-1',
                accountId: '123456789012',
                name: 'QA',
                buckets: ['demo'],
            });
            const [listed] = await store.list(scope);
            expect(listed).toEqual({
                id: result.id,
                provider: 'aws',
                name: 'QA',
                count: 1,
                verified: false,
                target: 'Account 123456789012 · us-east-1',
                expiresAt: expect.any(String),
                modules: ['posture'],
                iac: { kind: 'none' },
                issuer: expect.stringMatching(
                    new RegExp(`/cloud-identity/${result.id}$`),
                ),
                roleName: expect.stringMatching(/^kodus-/),
            });
            const left = Date.parse(listed.expiresAt!) - Date.now();
            expect(left).toBeGreaterThan(PENDING_TTL_MS - 60_000);
            expect(left).toBeLessThanOrEqual(PENDING_TTL_MS);
            expect(await store.setup(scope, result.id)).toEqual(result);
            // Editing changes modules and the Terraform source, never the account or identity.
            await expect(
                store.update({ ...scope, teamId: 'two' }, result.id, {
                    modules: { posture: true, threats: true },
                }),
            ).rejects.toThrow(/unavailable/);
            for (const bad of [
                { roleArn: 'arn:aws:iam::999999999999:role/x' },
                { buckets: [] },
                { modules: { posture: true, admin: true } },
                { iac: { kind: 'terraform', repositories: [] } },
            ])
                await expect(
                    store.update(scope, result.id, bad),
                ).rejects.toThrow(/Check the modules/);
            const updated = await store.update(scope, result.id, {
                modules: { posture: true, threats: true },
                iac: { kind: 'terraform', repositories: [{ id: 'r1' }] },
            });
            expect(updated.id).toBe(result.id);
            expect(JSON.stringify(updated.template)).toContain(
                'securityhub:GetFindings',
            );
            expect(JSON.stringify(result.template)).not.toContain(
                'securityhub:GetFindings',
            );
            const [edited] = await store.list(scope);
            expect(edited).toMatchObject({
                modules: ['posture', 'threats'],
                iac: { kind: 'terraform', repositories: [{ id: 'r1' }] },
                target: 'Account 123456789012 · us-east-1',
                count: 1,
            });
            // Never deployed: the template is the whole change, nothing waits.
            expect(updated.change).toEqual({
                added: ['threats'],
                removed: [],
                waiting: [],
                deploy: true,
            });
            const { change: _change, ...template } = updated;
            expect(await store.setup(scope, result.id)).toEqual(template);
            // Nothing of the key is in the database: OpenBao holds it.
            const stored = await db
                .collection('deep_scan_cloud_connections')
                .findOne({ id: result.id });
            expect(stored?.identity).toEqual({ signer: 'openbao-transit' });
            expect(JSON.stringify(stored)).not.toMatch(
                /PRIVATE KEY|"jwk"|encrypted/,
            );
            expect(await store.list({ ...scope, teamId: 'two' })).toEqual([]);
            // The team's account: any of its repositories may use it.
            await expect(
                resolveCloud(
                    result.id,
                    scope,
                    { ...repo, id: 'another-repo' },
                    'owner',
                    store,
                ),
            ).rejects.toThrow(/Verify/);
            await expect(
                store.disconnect(
                    { ...scope, organizationId: 'other' },
                    result.id,
                ),
            ).rejects.toThrow();
            // Unverified: no scan may use it yet.
            await expect(
                resolveCloud(result.id, scope, repo, 'owner', store),
            ).rejects.toThrow(/Verify/);
            await store.disconnect(scope, result.id);
            expect(signer.ids()).toEqual([]);
            await expect(
                resolveCloud(result.id, scope, repo, 'owner', store),
            ).rejects.toThrow();
            await expect(store.publicIdentity(result.id)).rejects.toThrow();
        } finally {
            process.env = env;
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
            };
            const store = new CloudConnections(db, fakeCloudSigner());
            const base = { name: 'Test', buckets: ['demostore'] };
            const projectNumber = '1234567890';
            const google = await store.prepare(scope, {
                ...base,
                provider: 'gcp',
                projectId: 'example-qa',
                projectNumber,
                buckets: ['demostore', 'second'],
            });
            const { id } = google;
            const { issuer, keys } = await store.publicIdentity(id);
            const [jwk] = keys;
            expect(issuer).toBe(
                'https://dashboard.example.com/api/proxy/api/cloud-identity/' +
                    id,
            );
            expect(jwk).not.toHaveProperty('d');
            expect(JSON.stringify(google)).not.toContain('PRIVATE KEY');
            const resolve = () => store.resolve(scope, id);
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
            expect(await store.test(scope, id)).toEqual({
                verified: false,
                observed: 1,
                total: 2,
                modules: { posture: false },
            });
            await expect(resolve()).rejects.toThrow(/Verify/);
            const [header, body, signature] = token.split('.');
            expect(
                JSON.parse(Buffer.from(header, 'base64url').toString()).kid,
            ).toBe(jwk.kid);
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
                    createPublicKey({ format: 'jwk', key: jwk as never }),
                    Buffer.from(signature, 'base64url'),
                ),
            ).toBe(true);
            partial = false;
            expect(await store.test(scope, id)).toEqual({
                verified: true,
                observed: 2,
                total: 2,
                modules: { posture: true },
            });
            await expect(resolve()).resolves.toMatchObject({ provider: 'gcp' });
            await store.disconnect(scope, id);
            await expect(store.publicIdentity(id)).rejects.toThrow();

            const azure = await store.prepare(scope, {
                ...base,
                provider: 'azure',
                tenantId: crypto.randomUUID(),
                subscriptionId: crypto.randomUUID(),
                resourceGroup: 'demo',
            });
            await expect(store.test(scope, azure.id)).rejects.toThrow(
                /client ID/,
            );
            const clientId = crypto.randomUUID();
            http.mockResolvedValueOnce(
                Response.json({ access_token: 'azure' }),
            ).mockResolvedValueOnce(
                Response.json({ properties: { isVersioningEnabled: true } }),
            );
            expect(await store.test(scope, azure.id, clientId)).toEqual({
                verified: true,
                observed: 1,
                total: 1,
                modules: { posture: true },
            });
            await expect(store.resolve(scope, azure.id)).resolves.toMatchObject(
                { clientId },
            );
            const aws = await store.prepare(scope, {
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
            expect(await store.test(scope, aws.id)).toEqual({
                verified: true,
                observed: 1,
                total: 1,
                modules: { posture: true },
                issuer: expect.stringMatching(
                    new RegExp(`/cloud-identity/${aws.id}$`),
                ),
                stackIssuer: expect.stringMatching(
                    new RegExp(`/cloud-identity/${aws.id}$`),
                ),
                roleArn: expect.stringMatching(
                    /^arn:aws:iam::123456789012:role\/kodus-/,
                ),
            });
            expect(sts.mock.calls[0][0]).toBeInstanceOf(
                AssumeRoleWithWebIdentityCommand,
            );
            expect(JSON.stringify(aws)).toContain('arn:aws:s3:::demostore');
            expect(
                (await store.list(scope)).every((item) => item.verified),
            ).toBe(true);
            // Verified: an added module waits until the cloud proves the grant.
            const hub = jest
                .spyOn(SecurityHubClient.prototype, 'send')
                .mockRejectedValue(new Error('AccessDenied') as never);
            jest.spyOn(GuardDutyClient.prototype, 'send').mockRejectedValue(
                new Error('AccessDenied') as never,
            );
            const asked = await store.update(scope, aws.id, {
                modules: { posture: true, threats: true },
            });
            expect(asked.change).toEqual({
                added: ['threats'],
                removed: [],
                waiting: ['threats'],
                deploy: true,
            });
            expect(JSON.stringify(asked.template)).toContain(
                'securityhub:GetFindings',
            );
            const awsItem = async () =>
                (await store.list(scope)).find((c) => c.id === aws.id);
            expect(await awsItem()).toMatchObject({
                modules: ['posture'],
                waiting: ['threats'],
            });
            expect((await store.setup(scope, aws.id)).change?.waiting).toEqual([
                'threats',
            ]);
            expect(await store.test(scope, aws.id)).toMatchObject({
                verified: true,
                modules: { posture: true, threats: false },
                waiting: ['threats'],
            });
            expect((await awsItem())?.modules).toEqual(['posture']);
            await store.discard(scope, aws.id);
            expect(await awsItem()).not.toHaveProperty('waiting');
            await store.update(scope, aws.id, {
                modules: { posture: true, threats: true },
            });
            hub.mockResolvedValue({ Findings: [] } as never);
            expect(await store.test(scope, aws.id)).toMatchObject({
                modules: { posture: true, threats: true },
                waiting: [],
            });
            const promoted = await awsItem();
            expect(promoted?.modules).toEqual(['posture', 'threats']);
            expect(promoted).not.toHaveProperty('waiting');
            // Removing stops at once; the template drops the grant.
            const dropped = await store.update(scope, aws.id, {
                modules: { posture: true },
            });
            expect(dropped.change).toEqual({
                added: [],
                removed: ['threats'],
                waiting: [],
                deploy: true,
            });
            expect((await awsItem())?.modules).toEqual(['posture']);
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

(gate.shouldSkip ? it.skip : it)(
    'expires connections left unverified for a day, with their keys, and keeps verified ones',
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
        const entries = db.collection('deep_scan_cloud_connections');
        const env = process.env;
        try {
            process.env = {
                ...env,
                API_FRONTEND_URL: 'https://dashboard.example.com',
            };
            const signer = fakeCloudSigner();
            const store = new CloudConnections(db, signer);
            const input = {
                provider: 'aws',
                region: 'us-east-1',
                accountId: '123456789012',
                buckets: [],
            };
            const [stale, legacy, kept, fresh] = await Promise.all(
                ['Stale', 'Legacy', 'Kept', 'Fresh'].map((name) =>
                    store.prepare(scope, { ...input, name }),
                ),
            );
            const old = new Date(Date.now() - PENDING_TTL_MS - 60_000);
            await entries.updateOne(
                { id: stale.id },
                { $set: { createdAt: old } },
            );
            await entries.updateOne(
                { id: legacy.id },
                { $unset: { createdAt: '' } },
            );
            await entries.updateOne(
                { id: kept.id },
                { $set: { createdAt: old, verified: true } },
            );

            // Expired before any sweep: hidden, and nothing can be done with it.
            for (const { id } of [stale, legacy]) {
                await expect(store.setup(scope, id)).rejects.toThrow(
                    /unavailable/,
                );
                await expect(store.test(scope, id)).rejects.toThrow(
                    /unavailable/,
                );
                await expect(store.publicIdentity(id)).rejects.toThrow();
            }
            expect(await store.publicIdentity(kept.id)).toHaveProperty('keys');

            const listed = await store.list(scope);
            expect(listed.map((c) => c.id).sort()).toEqual(
                [kept.id, fresh.id].sort(),
            );
            expect(
                (await entries.find(scope).toArray()).map((e) => e.id).sort(),
            ).toEqual([kept.id, fresh.id].sort());
            expect(signer.ids().sort()).toEqual([kept.id, fresh.id].sort());
            // A sweep that finds nothing changes nothing.
            expect(await store.sweep()).toBe(0);
        } finally {
            process.env = env;
            await entries.deleteMany(scope);
            await db.close();
        }
    },
    20000,
);

(gate.shouldSkip ? it.skip : it)(
    'checks a verified account in the background, one run at a time, for its own team only',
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
        const env = process.env;
        try {
            process.env = {
                ...env,
                API_FRONTEND_URL: 'https://dashboard.example.com',
            };
            const iac = {
                kind: 'terraform' as const,
                repositories: [{ id: '7' }],
            };
            const terraform = {
                read: jest.fn().mockResolvedValue({
                    declarations: [
                        {
                            repository: 'infra',
                            file: 's3.tf',
                            line: 2,
                            address: 'aws_s3_bucket.open',
                            name: 'open',
                        },
                    ],
                    files: 1,
                    partial: false,
                }),
            };
            const store = new CloudConnections(
                db,
                fakeCloudSigner(),
                terraform as never,
            );
            const { id } = await store.prepare(scope, {
                provider: 'aws',
                region: 'us-east-1',
                accountId: '123456789012',
                name: 'Prod',
                buckets: [],
                iac,
            });
            await expect(store.resolve(scope, id)).rejects.toThrow(/Verify/);
            await db
                .collection('deep_scan_cloud_connections')
                .updateOne({ id }, { $set: { verified: true } });
            jest.spyOn(STSClient.prototype, 'send').mockImplementation(
                async () => ({
                    Credentials: {
                        AccessKeyId: 'a',
                        SecretAccessKey: 's',
                        SessionToken: 't',
                    },
                }),
            );
            jest.spyOn(S3Client.prototype, 'send').mockImplementation(
                (async (command: { constructor: { name: string } }) => {
                    if (command.constructor.name === 'ListBucketsCommand')
                        return { Buckets: [{ Name: 'open' }] };
                    if (
                        command.constructor.name ===
                        'GetBucketPolicyStatusCommand'
                    )
                        return { PolicyStatus: { IsPublic: true } };
                    if (
                        command.constructor.name ===
                        'GetBucketVersioningCommand'
                    )
                        return { Status: 'Enabled' };
                    if (command.constructor.name === 'GetBucketLoggingCommand')
                        return { LoggingEnabled: {} };
                    return {};
                }) as never,
            );
            expect(await store.report(scope, id)).toEqual({ status: 'none' });
            await expect(
                store.resolve({ ...scope, teamId: 'two' }, id),
            ).rejects.toThrow(/unavailable/);
            // The scan reads the account and keeps it as the account check.
            const profile = await store.resolve(scope, id);
            const read = await store.readAccountForScan(scope, profile);
            expect(read?.findings).toHaveLength(1);
            // A cancelled scan says so, and does not replace the last full read.
            expect(
                await store.readAccountForScan(
                    scope,
                    profile,
                    AbortSignal.abort(),
                ),
            ).toMatchObject({ findings: [], failure: { cause: 'cancelled' } });
            const result = await store.report(scope, id);
            expect(result).toMatchObject({
                status: 'done',
                report: {
                    modules: { posture: 'read' },
                    findings: [
                        {
                            // The mock answers no Block Public Access: not read, so
                            // never said to be public outright.
                            severity: 'high',
                            title: 'Public by policy; Block Public Access not read',
                            resource: 'open',
                            code: {
                                repository: 'infra',
                                file: 's3.tf',
                                line: 2,
                                address: 'aws_s3_bucket.open',
                            },
                        },
                    ],
                    code: { files: 1, mapped: 1, partial: false },
                },
            });
            // The connection's own Terraform source, read for its own team.
            expect(terraform.read).toHaveBeenCalledWith(
                { organizationId: scope.organizationId, teamId: 'one' },
                iac,
            );
            await expect(
                store.report({ ...scope, teamId: 'two' }, id),
            ).rejects.toThrow(/unavailable/);
            // Not acting on an issue needs a reason, stays for the team only,
            // and survives the next scan's read.
            const key = 'exposure:Bucket is public';
            await expect(
                store.ignore(scope, id, { key }, 'a@x.io'),
            ).rejects.toThrow(/why/);
            await expect(
                store.ignore(
                    scope,
                    id,
                    { key, reason: 'site', extra: 1 },
                    'a@x.io',
                ),
            ).rejects.toThrow(/Choose/);
            await expect(
                store.ignore(
                    { ...scope, teamId: 'two' },
                    id,
                    { key, reason: 'site' },
                    'b@x.io',
                ),
            ).rejects.toThrow(/unavailable/);
            expect(
                await store.ignore(
                    scope,
                    id,
                    { key, reason: 'serves the site' },
                    'a@x.io',
                ),
            ).toEqual({ ignored: true });
            await store.ignore(
                scope,
                id,
                { key, reason: 'public website' },
                'a@x.io',
            );
            await store.readAccountForScan(scope, profile);
            const again = await store.report(scope, id);
            expect(again).toMatchObject({
                status: 'done',
                ignored: [{ key, reason: 'public website', by: 'a@x.io' }],
            });
            expect((again as { ignored: unknown[] }).ignored).toHaveLength(1);
            // A review date within the year is kept; past it, the mark is due.
            await expect(
                store.ignore(
                    scope,
                    id,
                    { key, reason: 'site', until: '2020-01-01' },
                    'a@x.io',
                ),
            ).rejects.toThrow(/review date/);
            const day = new Date(Date.now() + 30 * 86_400_000)
                .toISOString()
                .slice(0, 10);
            await store.ignore(
                scope,
                id,
                { key, reason: 'site', until: day },
                'a@x.io',
            );
            expect(await store.report(scope, id)).toMatchObject({
                ignored: [
                    { key, until: day + 'T23:59:59.999Z', expired: false },
                ],
            });
            await expect(
                store.ignore(scope, id, { key, undo: true }, 'a@x.io'),
            ).rejects.toThrow(/no longer accepted/);
            await store.ignore(
                scope,
                id,
                { key, undo: true, reason: 'site moved' },
                'a@x.io',
            );
            expect(await store.report(scope, id)).toMatchObject({
                ignored: [],
            });
            await store.disconnect(scope, id);
            expect(
                await db
                    .collection('deep_scan_cloud_reports')
                    .countDocuments({ connectionId: id }),
            ).toBe(0);
        } finally {
            jest.restoreAllMocks();
            process.env = env;
            await db
                .collection('deep_scan_cloud_connections')
                .deleteMany(scope);
            await db.collection('deep_scan_cloud_reports').deleteMany(scope);
            await db.close();
        }
    },
    20000,
);
