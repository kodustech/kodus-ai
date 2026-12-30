import { isDeepStrictEqual } from 'node:util';
import {
    CloudConnections,
    resolveCloud,
    signInFailure,
} from './cloud-connections';
import { checkModules } from './cloud-modules';
import { readStorage } from './cloud-read';
import * as account from './cloud-account';

jest.mock('./cloud-account', () => ({
    ...jest.requireActual('./cloud-account'),
    readAccount: jest.fn(),
}));
jest.mock('./cloud-modules', () => {
    const actual = jest.requireActual('./cloud-modules');
    return { ...actual, checkModules: jest.fn(actual.checkModules) };
});
import { inventory, compareBuckets } from '../domain/application-report';
import type { CloudConnection } from '../domain/cloud-connection';
import {
    ForbiddenException,
    ServiceUnavailableException,
} from '@nestjs/common';
import { UnconfiguredCloudSigner } from '../infrastructure/cloud-signer';
import { fakeConnection } from './decision-log.fake';
import { fakeCloudSigner } from '../test-support/fake-cloud-signer';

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
    buckets: ['example'],
    issueAssertion: async () => 'assertion',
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
it('binds lookup to the team, not to one repository, and refuses disconnected profiles', async () => {
    const findOne = jest.fn().mockResolvedValue(null);
    const store = new CloudConnections(
        { collection: () => ({ findOne }) } as never,
        fakeCloudSigner(),
    );
    await expect(
        resolveCloud(shared.id, org, repo, 'owner', store),
    ).rejects.toThrow(ForbiddenException);
    expect(findOne).toHaveBeenCalledWith({ ...org, id: shared.id });
    await expect(
        resolveCloud(shared.id, org, repo, undefined, store),
    ).rejects.toThrow();
    await expect(
        resolveCloud(shared.id + ',' + shared.id, org, repo, 'owner', store),
    ).rejects.toThrow();
    expect(findOne).toHaveBeenCalledTimes(1);
});
it('refuses new connections when no secret store signs them', async () => {
    const insertOne = jest.fn();
    const store = new CloudConnections(
        { collection: () => ({ insertOne }) } as never,
        new UnconfiguredCloudSigner(),
    );
    expect(store.available).toBe(false);
    await expect(
        store.prepare(org, {
            provider: 'aws',
            name: 'demo',
            accountId: '123456789012',
            region: 'us-east-1',
            buckets: ['example'],
        }),
    ).rejects.toThrow(ServiceUnavailableException);
    expect(insertOne).not.toHaveBeenCalled();
});
it('rejects credentials in connection inputs', async () => {
    const insertOne = jest.fn();
    const signer = fakeCloudSigner();
    const store = new CloudConnections(
        { collection: () => ({ insertOne }) } as never,
        signer,
    );
    await expect(
        store.prepare(org, {
            provider: 'aws',
            name: 'demo',
            accountId: '123456789012',
            region: 'us-east-1',
            buckets: ['example'],
            secret: 'private',
        }),
    ).rejects.toThrow();
    expect(insertOne).not.toHaveBeenCalled();
    expect(signer.ids()).toEqual([]);
});
it('refuses to read federated storage without a signed assertion', async () => {
    const request = jest.spyOn(global, 'fetch');
    const { issueAssertion: _, ...unsigned } = google;
    expect(await readStorage(unsigned as CloudConnection)).toEqual(
        new Map([['example', 'unknown']]),
    );
    expect(request).not.toHaveBeenCalled();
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

describe('readAccountForScan failures', () => {
    const profile: CloudConnection = {
        provider: 'aws',
        id: 'c_' + 'b'.repeat(32),
        name: 'prod',
        roleArn: 'arn:aws:iam::123456789012:role/kodus',
        region: 'us-east-1',
        buckets: [],
        issueAssertion: async () => 'jwt',
    } as CloudConnection;
    const setup = () => {
        const updateOne = jest.fn().mockResolvedValue({});
        const store = new CloudConnections(
            {
                collection: () => ({
                    createIndex: jest.fn().mockResolvedValue('i'),
                    updateOne,
                }),
            } as never,
            fakeCloudSigner(),
        );
        return { store, updateOne };
    };
    const throwing = (name: string, message = 'secret-internal-detail') =>
        (account.readAccount as jest.Mock).mockRejectedValue(
            Object.assign(new Error(message), { name }),
        );

    it('keeps a timeout as a category, never the error message', async () => {
        throwing('TimeoutError');
        const { store, updateOne } = setup();
        const read = await store.readAccountForScan(org, profile);
        expect(read.failure).toEqual({ cause: 'timeout' });
        const set = updateOne.mock.calls
            .map((c) => c[1].$set)
            .find((x) => x?.status === 'failed');
        expect(set.failure).toEqual({ cause: 'timeout' });
        expect(set).not.toHaveProperty('report');
        expect(JSON.stringify([read, updateOne.mock.calls])).not.toContain(
            'secret-internal-detail',
        );
    });

    it('keeps a refused sign-in as failed with its cause and region, and leaves the report alone', async () => {
        (account.readAccount as jest.Mock).mockResolvedValue({
            checkedAt: 'now',
            modules: {},
            findings: [],
            region: 'us-east-1',
            signIn: {
                error: 'CloudIssuerAddressError',
                cause: 'kodus-address',
                stage: 'kodus',
            },
        });
        const { store, updateOne } = setup();
        await store.readAccountForScan(org, profile);
        const sets = updateOne.mock.calls.map((c) => c[1].$set).filter(Boolean);
        const final = sets[sets.length - 1];
        expect(final).toMatchObject({
            status: 'failed',
            failure: {
                cause: 'kodus-address',
                error: 'CloudIssuerAddressError',
                region: 'us-east-1',
                stage: 'kodus',
            },
        });
        expect(final).not.toHaveProperty('report');
        expect(sets.some((x) => x.status === 'done')).toBe(false);
    });

    it('drops a kept report that is itself a refused sign-in or an empty read, so no stale record shows beside the failure', async () => {
        (account.readAccount as jest.Mock).mockResolvedValue({
            checkedAt: 'now',
            modules: {},
            findings: [],
            signIn: { error: 'ExpiredToken', cause: 'expired', stage: 'aws' },
        });
        const { store, updateOne } = setup();
        await store.readAccountForScan(org, profile);
        const drop = updateOne.mock.calls.find(
            (c) => c[1].$unset?.report === '',
        );
        expect(drop).toBeDefined();
        // Only a report that carries a sign-in, or read nothing, goes.
        expect(JSON.stringify(drop![0])).toContain('report.signIn');
        expect(drop![0].$or).toContainEqual({
            '$nor': expect.arrayContaining([
                { 'report.modules.posture': 'read' },
                { 'report.modules.governance': 'read' },
            ]),
            'report.findings': { $size: 0 },
        });
    });

    it('keeps the last good report when the cloud refused every module', async () => {
        const refused = {
            checkedAt: 'now',
            modules: { posture: 'denied', threats: 'denied' },
            findings: [],
        };
        (account.readAccount as jest.Mock).mockResolvedValue(refused);
        const { store, updateOne } = setup();
        updateOne.mockResolvedValue({ matchedCount: 1 });
        expect(await store.readAccountForScan(org, profile)).toEqual(refused);
        const [filter, update] = updateOne.mock.calls.at(-1)!;
        // Only over a report that read something.
        expect(filter.$or).toContainEqual({ 'report.modules.posture': 'read' });
        expect(update.$set).toMatchObject({
            status: 'failed',
            failure: { cause: 'all-modules-denied' },
        });
        expect(update.$set).not.toHaveProperty('report');

        // With none kept, it is stored: it says what was refused.
        const first = setup();
        first.updateOne.mockResolvedValue({ matchedCount: 0 });
        await first.store.readAccountForScan(org, profile);
        expect(first.updateOne.mock.calls.at(-1)![1].$set).toMatchObject({
            status: 'done',
            report: refused,
        });
    });

    it('maps other errors to read-error, and database errors to internal', async () => {
        throwing('Error');
        expect(
            (await setup().store.readAccountForScan(org, profile)).failure,
        ).toEqual({ cause: 'read-error' });
        throwing('MongoNetworkError');
        expect(
            (await setup().store.readAccountForScan(org, profile)).failure,
        ).toEqual({ cause: 'internal' });
    });

    it('answers cancelled and keeps the last good report when the scan was cancelled', async () => {
        (account.readAccount as jest.Mock).mockResolvedValue({
            checkedAt: 'now',
            modules: {},
            findings: [],
        });
        const { store, updateOne } = setup();
        const controller = new AbortController();
        controller.abort();
        const read = await store.readAccountForScan(
            org,
            profile,
            controller.signal,
        );
        expect(read.failure).toEqual({ cause: 'cancelled' });
        // Status only follows whether a report is kept; the report is not overwritten.
        const sets = updateOne.mock.calls.map((c) => JSON.stringify(c[1]));
        expect(
            sets.some((x) => x.includes('"report"') && !x.includes('$ifNull')),
        ).toBe(false);
        // A good report kept on cancel also clears a failure left by an earlier read.
        const pipeline = updateOne.mock.calls
            .map((c) => c[1])
            .find((u) => Array.isArray(u));
        expect(JSON.stringify(pipeline)).toContain('$$REMOVE');
    });

    it('reads the account when another scan began its first read at the same time', async () => {
        (account.readAccount as jest.Mock).mockResolvedValue({
            checkedAt: 'now',
            modules: { posture: 'read' },
            findings: [],
        });
        const { store, updateOne } = setup();
        updateOne.mockRejectedValueOnce(
            Object.assign(new Error('E11000'), { code: 11000 }),
        );
        const read = await store.readAccountForScan(org, profile);
        expect(read.failure).toBeUndefined();
        expect(read.checkedAt).toBe('now');
    });

    it('never lets a read that began earlier end over a later one', async () => {
        const doc: Record<string, unknown> = {};
        const updateOne = jest.fn(async (filter: any, update: any) => {
            if (filter.attempt && filter.attempt !== doc.attempt)
                return { matchedCount: 0 };
            Object.assign(doc, update.$set);
            return { matchedCount: 1 };
        });
        const store = new CloudConnections(
            {
                collection: () => ({
                    createIndex: jest.fn().mockResolvedValue('i'),
                    updateOne,
                }),
            } as never,
            fakeCloudSigner(),
        );
        const answer: ((report: unknown) => void)[] = [];
        (account.readAccount as jest.Mock).mockImplementation(
            () => new Promise((resolve) => answer.push(resolve)),
        );
        const good = (checkedAt: string) => ({
            checkedAt,
            modules: { posture: 'read' },
            findings: [],
        });
        const tick = () => new Promise((r) => setImmediate(r));
        const older = store.readAccountForScan(org, profile);
        await tick();
        const newer = store.readAccountForScan(org, profile);
        await tick();
        answer[1](good('newer'));
        await newer;
        answer[0](good('older'));
        // Its own scan still gets what it read.
        expect(await older).toMatchObject({ checkedAt: 'older' });
        expect(doc).toMatchObject({
            status: 'done',
            report: { checkedAt: 'newer' },
        });
    });

    it('keeps the last good report when the scan was cancelled while the code was read', async () => {
        (account.readAccount as jest.Mock).mockResolvedValue({
            checkedAt: 'now',
            modules: { posture: 'read' },
            findings: [],
        });
        const { store, updateOne } = setup();
        const controller = new AbortController();
        (store as any).terraform = {
            read: async () => {
                controller.abort();
                return { declarations: [], files: 0, partial: true };
            },
        };
        const read = await store.readAccountForScan(
            org,
            profile,
            controller.signal,
        );
        expect(read.failure).toEqual({ cause: 'cancelled' });
        expect(updateOne.mock.calls.filter(([, u]) => u.$set?.report)).toEqual(
            [],
        );
        expect(Array.isArray(updateOne.mock.lastCall[1])).toBe(true);
    });
});

describe('ignored issues of an account check', () => {
    const connection = {
        ...org,
        id: shared.id,
        verified: true,
        config: {
            provider: 'aws',
            roleArn: 'arn:aws:iam::123456789012:role/reader',
            region: 'us-east-1',
        },
    };
    const day = (n: number) =>
        new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    const who = { userId: 'u1', email: 'a@x.io' };
    const report = (extra: object = {}) => ({
        ...org,
        connectionId: shared.id,
        status: 'done',
        startedAt: new Date(1000),
        ...extra,
    });
    function build(reports: object[] = [report()]) {
        const fake = fakeConnection({ connections: [connection], reports });
        const store = new CloudConnections(fake.connection, fakeCloudSigner());
        return { store, fake };
    }

    // FAILS ON OLD CODE: a second ignore overwrote the first through $pull and $push.
    it('keeps each decision as an entry and never pulls or pushes on the report', async () => {
        const { store, fake } = build();
        await store.ignore(
            org,
            shared.id,
            { key: 'k', reason: 'r', until: day(30) },
            who,
        );
        await store.ignore(
            org,
            shared.id,
            { key: 'k', reason: 'again', until: day(60) },
            who,
        );
        expect(fake.decisions().map((d) => d.action)).toEqual([
            'accepted',
            'renewed',
        ]);
        expect(fake.decisions()[0]).toMatchObject({
            subject: { kind: 'cloud', key: 'k', connectionId: shared.id },
            accountLabel: 'Account 123456789012 · us-east-1',
            by: who,
        });
        expect(fake.writes.updateOne).not.toHaveBeenCalled();
        const { ignored } = (await store.report(org, shared.id)) as {
            ignored: { reason: string; history: number }[];
        };
        expect(ignored).toEqual([
            expect.objectContaining({ reason: 'again', history: 2 }),
        ]);
    });

    // FAILS ON OLD CODE: undo pulled the mark off the report.
    it('revokes with a reason and reads an older mark as the first entry', async () => {
        const old = {
            key: 'k',
            reason: 'old',
            by: 'o@x.io',
            at: new Date(Date.now() - 1000),
        };
        const { store, fake } = build([report({ ignored: [old] })]);
        await expect(
            store.ignore(org, shared.id, { key: 'k', undo: true }, who),
        ).rejects.toThrow('Say why this is no longer accepted.');
        expect(
            ((await store.report(org, shared.id)) as { ignored: unknown[] })
                .ignored,
        ).toHaveLength(1);
        await store.ignore(
            org,
            shared.id,
            { key: 'k', undo: true, reason: 'fixed' },
            who,
        );
        expect(fake.decisions()[0]).toMatchObject({
            action: 'revoked',
            reason: 'fixed',
        });
        expect(fake.writes.updateOne).not.toHaveBeenCalled();
        expect(
            ((await store.report(org, shared.id)) as { ignored: unknown[] })
                .ignored,
        ).toEqual([]);
        const history = await store.ignoredHistory(org, shared.id, {
            key: 'k',
        });
        expect(history.map((e) => e.action)).toEqual(['revoked', 'accepted']);
        expect(history[1]).toMatchObject({
            legacy: true,
            by: { email: 'o@x.io' },
        });
    });

    it('leaves out of the limit the issues past their review date', async () => {
        const marks = (days: number) =>
            Array.from({ length: 500 }, (_, i) => ({
                key: 'k' + i,
                reason: 'r',
                at: new Date(1000),
                until: new Date(Date.now() + days * 86_400_000),
            }));
        const one = { key: 'new', reason: 'r' };
        const full = build([report({ ignored: marks(30) })]);
        await expect(
            full.store.ignore(org, shared.id, one, who),
        ).rejects.toThrow('undo older ignored issues');
        const past = build([report({ ignored: marks(-1) })]);
        await expect(
            past.store.ignore(org, shared.id, one, who),
        ).resolves.toEqual({ ignored: true });
        // One past its date takes a new place too; an active one has its own.
        const again = build([
            report({
                ignored: [...marks(30), { ...marks(-1)[0], key: 'past' }],
            }),
        ]);
        await expect(
            again.store.ignore(org, shared.id, { ...one, key: 'past' }, who),
        ).rejects.toThrow('undo older ignored issues');
        await expect(
            again.store.ignore(org, shared.id, { ...one, key: 'k0' }, who),
        ).resolves.toEqual({ ignored: true });
    });

    it('asks for a deep scan with the cloud first when no check was stored', async () => {
        const { store } = build([]);
        await expect(
            store.ignore(org, shared.id, { key: 'k', reason: 'r' }, who),
        ).rejects.toThrow(/Run a deep scan/);
    });
});

describe('the issuer the stack was set up for', () => {
    const frontend = process.env.API_FRONTEND_URL;
    beforeEach(() => {
        process.env.API_FRONTEND_URL = 'https://app.example.test';
    });
    afterEach(() => {
        process.env.API_FRONTEND_URL = frontend;
    });
    const awsInput = {
        provider: 'aws',
        name: 'demo',
        accountId: '123456789012',
        region: 'us-east-1',
        buckets: ['example'],
    };
    const harness = () => {
        const signer = fakeCloudSigner();
        const docs: Record<string, any>[] = [];
        const updateOne = jest.fn().mockImplementation(async (_f, u) => {
            Object.assign(docs[0], u.$set);
            return { matchedCount: 1 };
        });
        const store = new CloudConnections(
            {
                collection: () => ({
                    createIndex: jest.fn().mockResolvedValue('i'),
                    find: () => ({
                        limit: () => ({ toArray: async () => [] }),
                    }),
                    insertOne: async (d: Record<string, any>) => {
                        docs.push(d);
                    },
                    findOne: async () => docs[0] ?? null,
                    updateOne,
                }),
            } as never,
            signer,
        );
        return { store, docs, updateOne, signer };
    };
    const issuerOf = (id: string) =>
        `https://app.example.test/api/proxy/api/cloud-identity/${id}`;

    it('stores the issuer the template names on prepare and refreshes it on update', async () => {
        const { store, docs } = harness();
        const setup = await store.prepare(org, awsInput);
        expect(docs[0].stackIssuer).toBe(issuerOf(setup.id));
        expect(JSON.stringify(setup)).toContain(issuerOf(setup.id));
        process.env.API_FRONTEND_URL = 'https://moved.example.test';
        await store.update(org, setup.id, { modules: { posture: true } });
        expect(docs[0].stackIssuer).toBe(
            `https://moved.example.test/api/proxy/api/cloud-identity/${setup.id}`,
        );
    });

    it('never lets the stored issuer feed discovery or the signed token', async () => {
        const { store, docs } = harness();
        const setup = await store.prepare(org, awsInput);
        docs[0].stackIssuer = 'https://evil.example';
        docs[0].verified = true;
        const identity = await store.publicIdentity(setup.id);
        expect(identity.issuer).toBe(issuerOf(setup.id));
        const profile = await store.resolve(org, setup.id);
        const jwt = await profile.issueAssertion!();
        const claims = JSON.parse(
            Buffer.from(jwt.split('.')[1], 'base64url').toString(),
        );
        expect(claims.iss).toBe(issuerOf(setup.id));
        // Only a well-formed value is ever carried to the display.
        expect(account.signedWithOf(profile as never).stackIssuer).toBe(
            undefined,
        );
    });

    it('carries a well-formed stack issuer into what a sign-in was made with', async () => {
        const { store, docs } = harness();
        const setup = await store.prepare(org, awsInput);
        docs[0].verified = true;
        const profile = await store.resolve(org, setup.id);
        expect(account.signedWithOf(profile as never)).toMatchObject({
            issuer: issuerOf(setup.id),
            stackIssuer: issuerOf(setup.id),
        });
    });
});

describe('a connection that stops signing in', () => {
    const at = (h: number) => new Date(Date.UTC(2026, 0, 1, h));
    const connected = () => ({
        ...org,
        id: 'c_' + 'b'.repeat(32),
        identity: { signer: 'openbao-transit' },
        verified: true,
        verifiedAt: at(1),
        checkedAt: at(1),
        active: { posture: true, threats: true },
        config: {
            provider: 'aws',
            name: 'demo',
            roleArn: 'arn:aws:iam::123456789012:role/demo',
            region: 'us-east-1',
            buckets: [],
            modules: { posture: true, threats: true },
        },
    });
    const store = (entry: Record<string, any>, reads: unknown[] = []) =>
        new CloudConnections(
            {
                collection: (name: string) => ({
                    createIndex: jest.fn().mockResolvedValue('i'),
                    find: () => ({
                        toArray: async () =>
                            name === 'deep_scan_cloud_reports'
                                ? reads
                                : [entry],
                        limit: () => ({ toArray: async () => [] }),
                    }),
                    findOne: async () => entry,
                    updateOne: async (_f: unknown, u: any) => {
                        Object.assign(entry, u.$set);
                        for (const key of Object.keys(u.$unset ?? {}))
                            delete entry[key];
                        return { matchedCount: 1 };
                    },
                }),
            } as never,
            fakeCloudSigner(),
        );

    it('keeps what was granted when the test could not sign in, and says so until one does', async () => {
        const entry = connected();
        const connections = store(entry);
        const check = jest.mocked(checkModules).mockResolvedValueOnce({
            modules: { posture: false, threats: false },
            observed: 0,
            signInError: new Error('refused'),
        });
        await connections.test(org, entry.id);
        const [failing] = await connections.list(org);
        expect(failing.active).toEqual({ posture: true, threats: true });
        expect(failing.signInFailedAt).toBeDefined();

        check.mockResolvedValueOnce({
            modules: { posture: true, threats: false },
            observed: 0,
        });
        await connections.test(org, entry.id);
        const [working] = await connections.list(org);
        expect(working.active).toEqual({ posture: true, threats: false });
        expect(working.signInFailedAt).toBeUndefined();
    });

    it('keeps what is saved for a part the cloud did not answer about, and names it', async () => {
        const entry = connected();
        const connections = store(entry);
        jest.mocked(checkModules).mockResolvedValueOnce({
            modules: { posture: false, threats: false },
            observed: 0,
            unanswered: ['threats'],
        });
        const result = await connections.test(org, entry.id);
        expect(result.unanswered).toEqual(['threats']);
        const [listed] = await connections.list(org);
        expect(listed.active).toEqual({ posture: false, threats: true });
    });

    it('says so when the last scan was refused', async () => {
        const entry = connected();
        const [listed] = await store(entry, [
            {
                connectionId: entry.id,
                status: 'failed',
                finishedAt: at(2),
                failure: { cause: 'token-rejected' },
            },
        ]).list(org);
        expect(listed.signInFailedAt).toBe(at(2).toISOString());
    });

    it.each([
        [
            'a later good test',
            { checkedAt: at(3) },
            'failed',
            'token-rejected',
            undefined,
        ],
        [
            'a later good scan',
            { checkedAt: at(1), signInFailedAt: at(1) },
            'done',
            undefined,
            undefined,
        ],
        [
            'a scan that signed in but timed out',
            { checkedAt: at(1) },
            'failed',
            'timeout',
            undefined,
        ],
        [
            'a cancelled scan after a failed test',
            { checkedAt: at(1), signInFailedAt: at(1) },
            'failed',
            'cancelled',
            at(1),
        ],
    ] as const)(
        'goes by the newest attempt: %s',
        (_name, entry, status, cause, expected) => {
            expect(
                signInFailure(entry, {
                    status,
                    finishedAt: at(2),
                    ...(cause && { failure: { cause } }),
                }),
            ).toEqual(expected);
        },
    );
});

it('verifies only the settings the test used, not ones saved meanwhile', async () => {
    const config = {
        provider: 'azure',
        name: 'demo',
        tenantId: uuid,
        subscriptionId: uuid,
        resourceGroup: 'demo',
        buckets: [],
    };
    const entry = {
        ...org,
        id: shared.id,
        identity: { signer: 'openbao-transit' },
        verified: false,
        createdAt: new Date(),
        config: structuredClone(config),
    };
    const updateOne = jest.fn(async (filter: any) => ({
        // The settings changed while the test ran.
        matchedCount: filter.verified === false ? 0 : 1,
    }));
    const store = new CloudConnections(
        {
            collection: () => ({ findOne: async () => entry, updateOne }),
        } as never,
        fakeCloudSigner(),
    );
    jest.mocked(checkModules).mockResolvedValueOnce({
        modules: { posture: true },
        observed: 0,
    });
    await expect(store.test(org, shared.id, uuid)).rejects.toThrow();
    const [filter] = updateOne.mock.calls.at(-1)!;
    expect(filter).toMatchObject({ ...org, id: shared.id, verified: false });
    // Neither what each module answered nor the verified mark.
    expect(updateOne.mock.calls.map(([f]) => f.config)).toEqual([
        config,
        config,
    ]);
});

describe('settings saved while a test of the connection finishes', () => {
    const frontend = process.env.API_FRONTEND_URL;
    beforeEach(() => {
        process.env.API_FRONTEND_URL = 'https://app.example.test';
    });
    afterEach(() => {
        process.env.API_FRONTEND_URL = frontend;
    });
    const config = {
        provider: 'aws',
        name: 'demo',
        region: 'us-east-1',
        roleArn: 'arn:aws:iam::123456789012:role/demo',
        buckets: [],
        modules: { posture: true },
    };
    const setup = (meanwhile: (doc: any, write: number) => void) => {
        const doc: any = {
            ...org,
            id: shared.id,
            identity: { signer: 'openbao-transit' },
            verified: false,
            createdAt: new Date(),
            config: structuredClone(config),
        };
        const updateOne = jest.fn(async (filter: any, update: any) => {
            meanwhile(doc, updateOne.mock.calls.length);
            const matches = Object.entries(filter).every(([key, value]) =>
                isDeepStrictEqual(doc[key] ?? null, value ?? null),
            );
            if (matches) Object.assign(doc, update.$set);
            return { matchedCount: matches ? 1 : 0 };
        });
        const store = new CloudConnections(
            {
                collection: () => ({
                    findOne: async () => structuredClone(doc),
                    updateOne,
                }),
            } as never,
            fakeCloudSigner(),
        );
        return { store, doc, updateOne };
    };
    const change = { modules: { posture: true, network: true } };

    it('never counts an added part as proven by a test that did not ask for it', async () => {
        const { store, doc } = setup((entry, write) => {
            if (write !== 1) return;
            entry.verified = true;
        });
        await store.update(org, shared.id, change);
        // Verified meanwhile, so the added part waits for its own test.
        expect(doc.config.modules).toEqual({ posture: true });
        expect(doc.pending).toMatchObject(change.modules);
    });

    it('asks to try again when the connection never stops changing', async () => {
        const { store, updateOne } = setup((entry, write) => {
            entry.config.name = 'demo-' + write;
        });
        await expect(store.update(org, shared.id, change)).rejects.toThrow(
            'Try again',
        );
        expect(updateOne).toHaveBeenCalledTimes(3);
    });
});
