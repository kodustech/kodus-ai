import { STSClient } from '@aws-sdk/client-sts';
import { S3Client } from '@aws-sdk/client-s3';
import { SecurityHubClient } from '@aws-sdk/client-securityhub';
import { GuardDutyClient } from '@aws-sdk/client-guardduty';
import { LLM } from '@libs/llm/llm';
import { BYOKProvider } from '@libs/llm/model-providers';
import { readAccount } from './cloud-account';
import { accountSummary } from './application-context';
import { awsCredentials, roleSessionName } from './cloud-read';
import { CloudConnections } from './cloud-connections';
import { reviewInventory } from './inventory-review';
import {
    SIGN_IN_TEXT,
    signInReport,
    signInText,
} from '../domain/cloud-sign-in';
import { fakeCloudSigner } from '../test-support/fake-cloud-signer';

const ID = 'c_' + 'a'.repeat(32);
const ROLE = 'arn:aws:iam::123456789012:role/kodus-deep-scan-x';
const aws = (modules: Record<string, boolean> = { threats: true }) =>
    ({
        id: ID,
        name: 'Prod',
        provider: 'aws',
        region: 'us-east-1',
        roleArn: ROLE,
        buckets: [],
        modules: { posture: true, ...modules },
        issueAssertion: async () => 'jwt',
    }) as never;
const failing = (name: string, message: string) =>
    Object.assign(new Error(message), { name });
const creds = {
    Credentials: {
        AccessKeyId: 'a',
        SecretAccessKey: 's',
        SessionToken: 't',
    },
};

let issuerBefore: string | undefined;
beforeEach(() => {
    issuerBefore = process.env.API_FRONTEND_URL;
    process.env.API_FRONTEND_URL = 'https://app.example.test';
});
afterEach(() => {
    jest.restoreAllMocks();
    process.env.API_FRONTEND_URL = issuerBefore;
});

describe('the role session names the scan in CloudTrail', () => {
    it('signs in with deep-scan-<scan id>, in the allowed charset and length', async () => {
        const scan = '5f1c0a9e-1b2c-4d3e-8f90-a1b2c3d4e5f6';
        const send = jest
            .spyOn(STSClient.prototype, 'send')
            .mockResolvedValue(creds as never);
        await awsCredentials(
            aws() as never,
            new STSClient({ region: 'us-east-1' }),
            AbortSignal.timeout(5000),
            scan,
        );
        const input = (send.mock.calls[0][0] as { input: any }).input;
        expect(input.RoleSessionName).toBe('deep-scan-' + scan);
        expect(input.RoleSessionName).toMatch(/^[\w+=,.@-]{2,64}$/);
        expect(input.RoleSessionName).toHaveLength(46);
    });
    it('sanitizes and truncates odd or long ids, and falls back without one', () => {
        expect(roleSessionName('a b/c:d')).toBe('deep-scan-a-b-c-d');
        const long = roleSessionName('x'.repeat(100));
        expect(long).toHaveLength(64);
        expect(long).toMatch(/^[\w+=,.@-]{2,64}$/);
        expect(roleSessionName()).toBe('deep-scan');
        expect(roleSessionName('test')).toBe('deep-scan-test');
    });
    it('reads an account with the scan id', async () => {
        const send = jest
            .spyOn(STSClient.prototype, 'send')
            .mockRejectedValue(failing('AccessDenied', 'no') as never);
        await readAccount(aws(), { scanId: 'scan-1' });
        expect(
            (send.mock.calls[0][0] as { input: any }).input.RoleSessionName,
        ).toBe('deep-scan-scan-1');
    });
});

describe('a refused sign-in is diagnosable', () => {
    const refused = async (message: string, name = 'InvalidIdentityToken') => {
        jest.spyOn(STSClient.prototype, 'send').mockRejectedValue(
            failing(name, message) as never,
        );
        return readAccount(aws());
    };
    it('stores the closed detail and what it signed with, never the message', async () => {
        const message =
            "Couldn't retrieve verification key from your identity provider, SECRET-MARKER";
        const report = await refused(message);
        expect(report.signIn?.cause).toBe('token-rejected');
        expect(report.signedWith).toEqual({
            issuer:
                'https://app.example.test/api/proxy/api/cloud-identity/' + ID,
            roleArn: ROLE,
            region: 'us-east-1',
            detail: 'key-fetch-failed',
        });
        expect(JSON.stringify(report)).not.toContain('SECRET-MARKER');
        expect(JSON.stringify(report)).not.toContain('verification key');
    });
    it.each([
        ['Incorrect token audience', 'audience-mismatch'],
        ['Token expired', 'token-expired'],
        ['something else', 'other'],
        [
            'No OpenIDConnect provider found in your account for https://x',
            'no-provider-for-issuer',
        ],
    ])('classifies %s as %s', async (message, detail) => {
        expect((await refused(message)).signedWith?.detail).toBe(detail);
    });
    it('shows the issuer, the role and the sentence for its detail on the row', async () => {
        const report = await refused('Unable to fetch the key, try later');
        const summary = accountSummary(aws(), report);
        expect(summary).toMatchObject({
            status: 'failed',
            detail: 'key-fetch-failed',
            signedWith: { roleArn: ROLE },
            enabled: ['posture', 'threats'],
        });
        expect(
            signInText(
                summary.cause!,
                summary.error,
                summary.stage,
                summary.detail,
                summary.signedWith?.issuer,
            ),
        ).toContain("could not fetch Kodus's signing keys from https://");
    });
});

describe('module reads tell not granted from failed', () => {
    const run = (modules: Record<string, boolean>, error: Error) => {
        jest.spyOn(STSClient.prototype, 'send').mockResolvedValue(
            creds as never,
        );
        for (const client of [S3Client, SecurityHubClient, GuardDutyClient])
            jest.spyOn(client.prototype, 'send').mockRejectedValue(
                error as never,
            );
        return readAccount(aws(modules));
    };
    it('reports an AccessDenied read as denied and any other error as failed', async () => {
        const denied = await run({}, failing('AccessDenied', 'no'));
        expect(denied.modules.posture).toBe('denied');
        const broken = await run({}, failing('SocketError', 'reset'));
        expect(broken.modules.posture).toBe('failed');
        const hub = await run({ threats: true }, failing('SocketError', 'x'));
        expect(hub.modules.threats).toBe('failed');
    });
    it('is never partly clean: a failed module with nothing read is not read', async () => {
        const report = await run({}, failing('SocketError', 'reset'));
        const summary = accountSummary(aws(), report);
        expect(summary.status).toBe('failed');
        expect(summary.cause).toBe('read-error');
        expect(summary.modules).toEqual({ posture: 'failed' });
    });
});

describe('disconnect and test name what the customer sees in AWS', () => {
    const entry = {
        id: ID,
        organizationId: 't',
        teamId: 'team',
        identity: { signer: 'openbao-transit' },
        verified: true,
        createdAt: new Date(),
        config: {
            name: 'Prod',
            provider: 'aws',
            region: 'us-east-1',
            roleArn: ROLE,
            buckets: ['b'],
        },
    };
    const store = () =>
        new CloudConnections(
            {
                collection: () => ({
                    findOne: async () => entry,
                    deleteOne: async () => ({ deletedCount: 1 }),
                    updateOne: async () => ({ matchedCount: 1 }),
                }),
            } as never,
            fakeCloudSigner(),
        );
    it('returns the role name and the issuer on disconnect', async () => {
        const result = await store().disconnect(
            { organizationId: 't', teamId: 'team' },
            ID,
        );
        expect(result).toMatchObject({
            removed: true,
            roleName: 'kodus-deep-scan-x',
            issuer:
                'https://app.example.test/api/proxy/api/cloud-identity/' + ID,
        });
    });
});

describe('Test connection says what AWS answered', () => {
    it('returns the cause, the detail, the issuer and the role', async () => {
        jest.spyOn(STSClient.prototype, 'send').mockRejectedValue(
            failing(
                'InvalidIdentityToken',
                'Incorrect token audience',
            ) as never,
        );
        const signer = fakeCloudSigner();
        await signer.create(ID);
        const store = new CloudConnections(
            {
                collection: () => ({
                    findOne: async () => ({
                        id: ID,
                        organizationId: 't',
                        teamId: 'team',
                        identity: { signer: 'openbao-transit' },
                        verified: false,
                        createdAt: new Date(),
                        config: {
                            name: 'Prod',
                            provider: 'aws',
                            region: 'us-east-1',
                            roleArn: ROLE,
                            buckets: [],
                        },
                    }),
                    updateOne: async () => ({ matchedCount: 1 }),
                }),
            } as never,
            signer,
        );
        const result = await store.test(
            { organizationId: 't', teamId: 'team' },
            ID,
        );
        expect(result).toMatchObject({
            verified: false,
            cause: 'token-rejected',
            detail: 'audience-mismatch',
            roleArn: ROLE,
            issuer:
                'https://app.example.test/api/proxy/api/cloud-identity/' + ID,
        });
    });
});

describe('a refused sign-in never reads as verified', () => {
    it('reports not verified when modules wait and AWS refuses the token', async () => {
        jest.spyOn(STSClient.prototype, 'send').mockRejectedValue(
            failing(
                'InvalidIdentityToken',
                'No OpenIDConnect provider found',
            ) as never,
        );
        const signer = fakeCloudSigner();
        await signer.create(ID);
        const store = new CloudConnections(
            {
                collection: () => ({
                    findOne: async () => ({
                        id: ID,
                        organizationId: 't',
                        teamId: 'team',
                        identity: { signer: 'openbao-transit' },
                        verified: true,
                        createdAt: new Date(),
                        pending: { posture: true, threats: true },
                        config: {
                            name: 'Prod',
                            provider: 'aws',
                            region: 'us-east-1',
                            roleArn: ROLE,
                            buckets: [],
                            modules: { posture: true },
                        },
                    }),
                    updateOne: async () => ({ matchedCount: 1 }),
                }),
            } as never,
            signer,
        );
        const result = await store.test(
            { organizationId: 't', teamId: 'team' },
            ID,
        );
        expect(result.verified).toBe(false);
        expect(result.cause).toBeDefined();
    });
});

describe('the review never asks for credentials', () => {
    const report = {
        partial: false,
        catalog: false,
        sources: [],
        buckets: [],
        accounts: [
            {
                connectionId: ID,
                name: 'Prod',
                status: 'failed',
                signIn: 'token-rejected',
                cause: 'token-rejected',
                error: 'InvalidIdentityToken',
                stage: 'aws',
                signedWith: {
                    issuer: 'https://app.example.test/i',
                    roleArn: ROLE,
                    detail: 'other',
                },
                total: 0,
                findings: [],
            },
        ],
    } as never;
    const slot = {
        provider: BYOKProvider.OPENAI_COMPATIBLE,
        model: 'm',
        apiKey: 'k',
    };
    it('puts the sentence, issuer and role in the prompt, and replaces a credential request', async () => {
        const run = jest.spyOn(LLM, 'run').mockResolvedValue({
            cloud: 'Please supply valid credentials.',
        } as never);
        const review = await reviewInventory(report, ['cloud'], slot, 'org');
        const call = run.mock.calls[0][0] as { system: string; user: string };
        expect(call.system).toContain(
            'Deep Scan signs in without stored credentials. Never tell the user to supply credentials. Use the given sentence.',
        );
        expect(call.user).toContain('https://app.example.test/i');
        expect(call.user).toContain(ROLE);
        expect(review.cloud).toContain(
            'Kodus tried to sign in as https://app.example.test/i to',
        );
        expect(review.cloud).toContain(
            'In the AWS console, IAM, Identity providers',
        );
        expect(review.cloud).not.toMatch(/credential/i);
        expect(SIGN_IN_TEXT['token-rejected']).not.toMatch(/supply/);
    });
    it('replaces a model sentence about the sign-in with the row text, verbatim', async () => {
        jest.spyOn(LLM, 'run').mockResolvedValue({
            cloud: 'Prod was not read. Redeploy the stack and rotate the role.',
        } as never);
        const review = await reviewInventory(report, ['cloud'], slot, 'org');
        const row = signInReport({
            cause: 'token-rejected',
            error: 'InvalidIdentityToken',
            stage: 'aws',
            signedWith: {
                issuer: 'https://app.example.test/i',
                roleArn: ROLE,
                detail: 'other',
            },
        });
        expect(review.cloud).toBe('Prod was not read. ' + row);
        expect(review.cloud).not.toMatch(/rotate/);
    });
    it('keeps a line that does not ask for credentials', async () => {
        jest.spyOn(LLM, 'run').mockResolvedValue({
            cloud: 'Prod was not read.',
        } as never);
        const review = await reviewInventory(report, ['cloud'], slot, 'org');
        expect(review.cloud).toBe('Prod was not read.');
    });
});
