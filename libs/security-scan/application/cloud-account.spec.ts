import { EC2Client } from '@aws-sdk/client-ec2';
import { STSClient } from '@aws-sdk/client-sts';
import { S3Client } from '@aws-sdk/client-s3';
import { SecurityHubClient } from '@aws-sdk/client-securityhub';
import { GuardDutyClient } from '@aws-sdk/client-guardduty';
import { findingIds } from '../domain/fix-queue';
import {
    checkBucket,
    groupBucketFindings,
    GUARDDUTY_FILTER,
    HUB_FILTER,
    MAX_HUB_PAGES,
    readAccount,
    untrusted,
} from './cloud-account';
import { accountSummary } from './application-context';
import { CloudSignerUnavailableError } from '../infrastructure/cloud-signer';
import { CloudIssuerAddressError } from './cloud-identity';

const aws = (modules: Record<string, boolean>, buckets: string[] = []) =>
    ({
        id: 'c_' + 'a'.repeat(32),
        name: 'Prod',
        provider: 'aws',
        region: 'us-east-1',
        roleArn: 'arn:aws:iam::123456789012:role/kodus-x',
        buckets,
        modules: { posture: true, ...modules },
        issueAssertion: async () => 'jwt',
    }) as never;
const named = (name: string) => Object.assign(new Error(name), { name });
type Command = {
    constructor: { name: string };
    input: Record<string, unknown>;
};

function mockAws(handlers: Record<string, (input: never) => unknown>) {
    const calls: string[] = [];
    jest.spyOn(STSClient.prototype, 'send').mockImplementation(async () => ({
        Credentials: {
            AccessKeyId: 'a',
            SecretAccessKey: 's',
            SessionToken: 't',
        },
    }));
    for (const client of [S3Client, SecurityHubClient, GuardDutyClient])
        jest.spyOn(client.prototype, 'send').mockImplementation((async (
            command: Command,
        ) => {
            const name = command.constructor.name.replace(/Command$/, '');
            calls.push(name);
            const handler = handlers[client.name + '.' + name];
            if (!handler) throw named('AccessDenied');
            return handler(command.input as never);
        }) as never);
    return calls;
}
afterEach(() => jest.restoreAllMocks());

it('lists every bucket and reports public, unencrypted, unversioned and unlogged ones, worst first', async () => {
    mockAws({
        'S3Client.ListBuckets': () => ({
            Buckets: [{ Name: 'open' }, { Name: 'tidy' }],
        }),
        'S3Client.GetBucketPolicyStatus': ({ Bucket }: { Bucket: string }) => {
            if (Bucket === 'tidy') throw named('NoSuchBucketPolicy');
            return { PolicyStatus: { IsPublic: true } };
        },
        'S3Client.GetBucketEncryption': ({ Bucket }: { Bucket: string }) => {
            if (Bucket === 'open')
                throw named('ServerSideEncryptionConfigurationNotFoundError');
            return {};
        },
        'S3Client.GetBucketVersioning': ({ Bucket }: { Bucket: string }) => ({
            Status: Bucket === 'tidy' ? 'Enabled' : undefined,
        }),
        'S3Client.GetBucketLogging': ({ Bucket }: { Bucket: string }) =>
            Bucket === 'tidy' ? { LoggingEnabled: { TargetBucket: 'l' } } : {},
    });
    const report = await readAccount(aws({}));
    expect(report.modules).toEqual({ posture: 'read' });
    expect(report.posture).toEqual({
        buckets: 2,
        checked: 2,
        notRead: 0,
        leftOut: 0,
        truncated: false,
        // Of the one public policy: its Block Public Access was refused.
        publicAccessBlock: { read: 0, notRead: 1 },
    });
    expect(report.region).toBe('us-east-1');
    expect(
        report.findings.map((f) => [f.severity, f.title, f.resource]),
    ).toEqual([
        ['high', 'Public by policy; Block Public Access not read', 'open'],
        ['medium', 'Versioning is off', 'open'],
        ['low', 'Access logging is off', 'open'],
    ]);
});

it('reports a module the cloud refuses as denied, never as clean', async () => {
    const calls = mockAws({});
    const report = await readAccount(aws({ threats: true }));
    expect(report.modules).toEqual({
        posture: 'denied',
        threats: 'denied',
    });
    expect(report.findings).toEqual([]);
    // Security Hub refused: GuardDuty is tried before giving up.
    expect(calls).toEqual(
        expect.arrayContaining(['GetFindings', 'ListDetectors']),
    );
});

it('reports a refused sign-in as such, without blaming any module', async () => {
    const calls = mockAws({});
    jest.spyOn(STSClient.prototype, 'send').mockImplementation((async () => {
        throw named('InvalidIdentityToken');
    }) as never);
    const report = await readAccount(aws({ threats: true }));
    expect(report.signIn).toEqual({
        error: 'InvalidIdentityToken',
        cause: 'token-rejected',
        stage: 'aws',
    });
    expect(report.modules).toEqual({});
    expect(report.findings).toEqual([]);
    expect(calls).toEqual([]);
});

it('reads only the listed buckets, without listing the account', async () => {
    const calls = mockAws({
        'S3Client.GetBucketPolicyStatus': () => ({
            PolicyStatus: { IsPublic: false },
        }),
        'S3Client.GetBucketEncryption': () => ({}),
        'S3Client.GetBucketVersioning': () => ({ Status: 'Enabled' }),
        'S3Client.GetBucketLogging': () => ({ LoggingEnabled: {} }),
    });
    const report = await readAccount(aws({}, ['only-this']));
    expect(calls).not.toContain('ListBuckets');
    expect(report.posture).toMatchObject({ buckets: 1, checked: 1 });
    expect(report.findings).toEqual([]);
});

it('takes threats from Security Hub, account controls apart, and from GuardDuty when Security Hub is off', async () => {
    const queries: { ProductName?: unknown; ComplianceStatus?: unknown }[] = [];
    mockAws({
        'S3Client.ListBuckets': () => ({ Buckets: [] }),
        'SecurityHubClient.GetFindings': ({
            Filters,
        }: {
            Filters: {
                ProductName: { Comparison: string }[];
                ComplianceStatus?: unknown;
            };
        }) => {
            queries.push(Filters);
            return Filters.ProductName[0].Comparison === 'EQUALS'
                ? {
                      Findings: [
                          {
                              Title: 'S3 buckets should block public access',
                              Severity: { Label: 'HIGH' },
                              Resources: [{ Id: 'arn:aws:s3:::b' }],
                              ProductName: 'Security Hub',
                          },
                          {
                              Title: 'Security groups should not allow unrestricted access to ports with high risk',
                              Severity: { Label: 'CRITICAL' },
                              Resources: [{ Id: 'sg-1' }],
                              ProductName: 'Security Hub',
                              Remediation: {
                                  Recommendation: {
                                      Text: 'Remove the 0.0.0.0/0 rule.',
                                      Url: 'https://docs.aws.amazon.com/console/securityhub/EC2.19/remediation',
                                  },
                              },
                          },
                          {
                              Title: 'Hardware MFA should be enabled for the root user',
                              Severity: { Label: 'CRITICAL' },
                              Resources: [{ Id: 'AWS::::Account:1' }],
                              ProductName: 'Security Hub',
                              Remediation: {
                                  Recommendation: {
                                      Text: 'Add a hardware MFA device.',
                                      Url: 'https://evil.example/aws',
                                  },
                              },
                          },
                      ],
                  }
                : {
                      Findings: [
                          {
                              Title: 'Root account used\u0007 recently',
                              Severity: { Label: 'HIGH' },
                              Resources: [
                                  { Id: 'arn:aws:iam::123456789012:root' },
                              ],
                              ProductName: 'GuardDuty',
                          },
                          {
                              Title: 'CVE-2026-4738 - zlib',
                              Severity: { Label: 'CRITICAL' },
                              Resources: [{ Id: 'arn:aws:ecr:repo/app' }],
                              ProductName: 'Inspector',
                              Vulnerabilities: [
                                  {
                                      Id: 'CVE-2026-4738',
                                      VulnerablePackages: [
                                          {
                                              Name: 'zlib',
                                              FixedInVersion: '1.3.2',
                                          },
                                      ],
                                  },
                              ],
                          },
                      ],
                  };
        },
    });
    const hub = await readAccount(aws({ threats: true }));
    expect(hub.threats).toEqual({
        source: 'Security Hub',
        filter: HUB_FILTER,
        pages: 2,
    });
    expect(queries).toEqual([
        expect.objectContaining({
            ProductName: [{ Value: 'Security Hub', Comparison: 'EQUALS' }],
            ComplianceStatus: [{ Value: 'FAILED', Comparison: 'EQUALS' }],
        }),
        expect.objectContaining({
            ProductName: [{ Value: 'Security Hub', Comparison: 'NOT_EQUALS' }],
        }),
    ]);
    const byTitle = Object.fromEntries(hub.findings.map((f) => [f.title, f]));
    expect(
        byTitle[
            'Security groups should not allow unrestricted access to ports with high risk'
        ],
    ).toMatchObject({
        // A control the account fails is not proof anyone can reach it.
        kind: 'account',
        fix: {
            text: 'Remove the 0.0.0.0/0 rule.',
            url: 'https://docs.aws.amazon.com/console/securityhub/EC2.19/remediation',
        },
    });
    expect(byTitle['S3 buckets should block public access'].kind).toBe(
        'account',
    );
    // A link outside AWS or NVD is dropped; the text stays.
    expect(
        byTitle['Hardware MFA should be enabled for the root user'],
    ).toMatchObject({
        kind: 'account',
        fix: { text: 'Add a hardware MFA device.' },
    });
    expect(
        byTitle['Hardware MFA should be enabled for the root user'].fix,
    ).not.toHaveProperty('url');
    expect(byTitle['Root account used recently']).toMatchObject({
        module: 'threats',
        severity: 'high',
        kind: 'threat',
        resource: 'arn:aws:iam::123456789012:root',
    });
    expect(byTitle['CVE-2026-4738 - zlib']).toMatchObject({
        kind: 'vulnerability',
        package: 'zlib',
        fixedIn: '1.3.2',
        fix: {
            text: 'Upgrade zlib to 1.3.2 or later, then rebuild and redeploy.',
        },
    });
    jest.restoreAllMocks();
    mockAws({
        'S3Client.ListBuckets': () => ({ Buckets: [] }),
        'GuardDutyClient.ListDetectors': () => ({ DetectorIds: ['d1'] }),
        'GuardDutyClient.ListFindings': () => ({ FindingIds: ['f1'] }),
        'GuardDutyClient.GetFindings': () => ({
            Findings: [
                {
                    Title: 'EC2 instance talking to a known bad IP',
                    Severity: 8,
                    Type: 'Backdoor:EC2/C&CActivity.B',
                    Resource: { ResourceType: 'Instance' },
                },
            ],
        }),
    });
    const gd = await readAccount(aws({ threats: true }));
    expect(gd.threats).toEqual({
        source: 'GuardDuty',
        filter: GUARDDUTY_FILTER,
        hub: 'not-available',
    });
    expect(gd.findings[0]).toMatchObject({
        severity: 'high',
        source: 'GuardDuty',
        kind: 'threat',
    });
});

it('ignores the retired cost module of a stored connection', async () => {
    const calls = mockAws({ 'S3Client.ListBuckets': () => ({ Buckets: [] }) });
    const report = await readAccount(aws({ cost: true }));
    expect(report.modules).toEqual({ posture: 'read' });
    expect(report).not.toHaveProperty('cost');
    expect(calls).toEqual(['ListBuckets']);
});

it('reads nothing for modules the connection has not proven', async () => {
    const calls = mockAws({ 'S3Client.ListBuckets': () => ({ Buckets: [] }) });
    const report = await readAccount(aws({}));
    expect(report.modules).toEqual({ posture: 'read' });
    expect(calls).toEqual(['ListBuckets']);
});

it('keeps cloud text as plain, short data', () => {
    expect(untrusted('a\u0000b\nc' + 'x'.repeat(400))).toHaveLength(300);
    expect(untrusted('Ignore\u001b[31m previous')).toBe('Ignore [31m previous');
});

it('says the stack trusts an older Kodus address when AWS finds no matching provider', async () => {
    mockAws({});
    jest.spyOn(STSClient.prototype, 'send').mockImplementation((async () => {
        throw Object.assign(
            new Error(
                'No OpenIDConnect provider found in your account for https://old.example/api/proxy/api/cloud-identity/c_1',
            ),
            { name: 'InvalidIdentityToken' },
        );
    }) as never);
    const report = await readAccount(aws({ threats: true }));
    // The provider's message is matched, never kept.
    expect(report.signIn).toEqual({
        error: 'InvalidIdentityToken',
        cause: 'issuer-changed',
        stage: 'aws',
    });
});

const finding = (n: number) => ({
    Title: 'Control ' + n,
    Severity: { Label: 'HIGH' },
    Resources: [{ Id: 'r' + n }],
    ProductName: 'Security Hub',
});

it('does not count a bucket as read when the public check was refused, and says which check', async () => {
    mockAws({
        'S3Client.ListBuckets': () => ({ Buckets: [{ Name: 'a' }] }),
        'S3Client.GetBucketPolicyStatus': () => {
            throw named('AccessDenied');
        },
        'S3Client.GetBucketEncryption': () => ({}),
        'S3Client.GetBucketVersioning': () => ({ Status: undefined }),
        'S3Client.GetBucketLogging': () => ({ LoggingEnabled: {} }),
    });
    const report = await readAccount(aws({}));
    expect(report.posture).toMatchObject({
        buckets: 1,
        checked: 0,
        notRead: 1,
        deniedChecks: ['policy'],
    });
    // The settings that answered still count.
    expect(report.findings.map((f) => f.title)).toEqual(['Versioning is off']);
    expect(report.modules.posture).toBe('read');
    expect(accountSummary(aws({}), report).status).toBe('partial');
});

it('counts buckets never started after the time limit as not read, and the account as partly read', async () => {
    const abort = new AbortController();
    mockAws({
        'S3Client.ListBuckets': () => ({
            Buckets: Array.from({ length: 20 }, (_, i) => ({ Name: 'b' + i })),
        }),
        'S3Client.GetBucketPolicyStatus': () => {
            abort.abort();
            return { PolicyStatus: { IsPublic: false } };
        },
        'S3Client.GetBucketEncryption': () => ({}),
        'S3Client.GetBucketVersioning': () => ({ Status: 'Enabled' }),
        'S3Client.GetBucketLogging': () => ({ LoggingEnabled: {} }),
    });
    const report = await readAccount(aws({}), { signal: abort.signal });
    expect(report.posture).toMatchObject({
        buckets: 20,
        checked: 1,
        notRead: 19,
        leftOut: 0,
    });
    expect(accountSummary(aws({}), report)).toMatchObject({
        status: 'partial',
        coverage: { region: 'us-east-1', buckets: { read: 1, notRead: 19 } },
    });
});

it('does not count a bucket whose calls were cut by the time limit while it was in flight', async () => {
    const abort = new AbortController();
    mockAws({
        'S3Client.ListBuckets': () => ({
            Buckets: Array.from({ length: 3 }, (_, i) => ({ Name: 'b' + i })),
        }),
        'S3Client.GetBucketPolicyStatus': () => {
            abort.abort();
            throw named('AbortError');
        },
        'S3Client.GetBucketEncryption': () => {
            throw named('AbortError');
        },
        'S3Client.GetBucketVersioning': () => {
            throw named('AbortError');
        },
        'S3Client.GetBucketLogging': () => {
            throw named('AbortError');
        },
    });
    const report = await readAccount(aws({}), { signal: abort.signal });
    expect(report.posture).toMatchObject({
        buckets: 3,
        checked: 0,
        notRead: 3,
        timedOut: true,
    });
    expect(report.posture?.deniedChecks).toBeUndefined();
});

it('follows Security Hub pages, reads only, and says when the page cap was hit', async () => {
    const calls = mockAws({
        'S3Client.ListBuckets': () => ({ Buckets: [] }),
        'SecurityHubClient.GetFindings': ({
            NextToken,
            Filters,
        }: {
            NextToken?: string;
            Filters: { ProductName: { Comparison: string }[] };
        }) => {
            // The controls group has 3 pages; the other group is empty.
            if (Filters.ProductName[0].Comparison !== 'EQUALS')
                return { Findings: [] };
            const n = NextToken ? Number(NextToken) : 1;
            return {
                Findings: [finding(n)],
                ...(n < 3 && { NextToken: String(n + 1) }),
            };
        },
    });
    const report = await readAccount(aws({ threats: true }));
    expect(report.findings.map((f) => f.title)).toEqual([
        'Control 1',
        'Control 2',
        'Control 3',
    ]);
    expect(report.threats).toMatchObject({ pages: 4 });
    expect(report.threats?.capped).toBeUndefined();
    expect(new Set(calls.filter((c) => !/^(Get|List)/.test(c)))).toEqual(
        new Set(['STS'].filter(() => false)),
    );
    jest.restoreAllMocks();
    const endless = mockAws({
        'S3Client.ListBuckets': () => ({ Buckets: [] }),
        'SecurityHubClient.GetFindings': () => ({
            Findings: [finding(1)],
            NextToken: 'more',
        }),
    });
    const capped = await readAccount(aws({ threats: true }));
    expect(capped.threats).toMatchObject({
        capped: true,
        pages: 2 * MAX_HUB_PAGES,
    });
    expect(endless.filter((c) => c === 'GetFindings')).toHaveLength(
        2 * MAX_HUB_PAGES,
    );
});

it('keeps what Security Hub answered when it fails partway, and says GuardDuty was read when it did not answer at all', async () => {
    let page = 0;
    mockAws({
        'S3Client.ListBuckets': () => ({ Buckets: [] }),
        'SecurityHubClient.GetFindings': ({
            Filters,
        }: {
            Filters: { ProductName: { Comparison: string }[] };
        }) => {
            if (Filters.ProductName[0].Comparison !== 'EQUALS')
                return { Findings: [] };
            if (page++) throw named('ThrottlingException');
            return { Findings: [finding(1)], NextToken: 'x' };
        },
    });
    const partly = await readAccount(aws({ threats: true }));
    expect(partly.findings).toHaveLength(1);
    expect(partly.threats).toMatchObject({ incomplete: 'error' });
    expect(accountSummary(aws({}), partly).status).toBe('partial');
    jest.restoreAllMocks();
    mockAws({
        'S3Client.ListBuckets': () => ({ Buckets: [] }),
        'GuardDutyClient.ListDetectors': () => ({ DetectorIds: [] }),
    });
    const off = await readAccount(aws({ threats: true }));
    expect(off.threats).toEqual({ source: 'none', hub: 'not-available' });
});

it('does not say Security Hub is off when it was throttled on the first page', async () => {
    mockAws({
        'S3Client.ListBuckets': () => ({ Buckets: [] }),
        'SecurityHubClient.GetFindings': () => {
            throw named('ThrottlingException');
        },
        'GuardDutyClient.ListDetectors': () => ({ DetectorIds: [] }),
    });
    const report = await readAccount(aws({ threats: true }));
    expect(report.threats).toEqual({ source: 'none', incomplete: 'error' });
    expect(report.threats?.hub).toBeUndefined();
});

it('calls an account whose every module was refused not read, with its cause, never partly read', () => {
    const summary = accountSummary(aws({}), {
        checkedAt: new Date().toISOString(),
        modules: { posture: 'denied', threats: 'denied' },
        findings: [],
    });
    expect(summary).toMatchObject({
        status: 'failed',
        cause: 'all-modules-denied',
        modules: { posture: 'denied', threats: 'denied' },
    });
});

it('keeps the sign-in cause on both fields, and lists the modules refused in a partial read', () => {
    expect(
        accountSummary(aws({}), {
            checkedAt: 'now',
            modules: {},
            findings: [],
            signIn: { error: 'AccessDenied', cause: 'trust-denied' },
        }),
    ).toMatchObject({ signIn: 'trust-denied', cause: 'trust-denied' });
    const partly = accountSummary(aws({}), {
        checkedAt: 'now',
        modules: { posture: 'read', threats: 'denied' },
        findings: [],
    });
    expect(partly.status).toBe('partial');
    expect(partly.modules).toEqual({ posture: 'read', threats: 'denied' });
    expect(
        accountSummary(aws({}), {
            checkedAt: 'now',
            modules: {},
            findings: [],
            failure: { cause: 'timeout' },
        }),
    ).toMatchObject({ status: 'failed', cause: 'timeout' });
});

it('pairs the versioning command with a lifecycle rule and keeps a public bucket as exposure', async () => {
    mockAws({
        'S3Client.ListBuckets': () => ({ Buckets: [{ Name: 'bucket-one' }] }),
        'S3Client.GetBucketPolicyStatus': () => ({
            PolicyStatus: { IsPublic: true },
        }),
        'S3Client.GetBucketEncryption': () => ({}),
        'S3Client.GetBucketVersioning': () => ({ Status: undefined }),
        'S3Client.GetBucketLogging': () => ({ LoggingEnabled: {} }),
    });
    const report = await readAccount(aws({}, ['bucket-one']));
    const byTitle = Object.fromEntries(
        report.findings.map((f) => [f.title, f]),
    );
    expect(
        byTitle['Public by policy; Block Public Access not read'],
    ).toBeDefined();
    const fix = byTitle['Versioning is off'].fix;
    expect(fix?.command).toContain('put-bucket-versioning');
    // It replaces every rule of the bucket: only when there is none.
    expect(fix?.then).toMatch(
        /^aws s3api get-bucket-lifecycle-configuration .*grep -q NoSuchLifecycleConfiguration && aws s3api put-bucket-lifecycle-configuration/,
    );
    expect(fix?.then).toContain('NoncurrentVersionExpiration');
    expect(fix?.text).toContain('get-bucket-lifecycle-configuration');
});

describe('sign-in cause and retry', () => {
    const withToken = (issue: () => Promise<string>) =>
        ({
            ...(aws({ threats: true }) as object),
            issueAssertion: issue,
        }) as never;
    const sts = (send: () => unknown) =>
        jest
            .spyOn(STSClient.prototype, 'send')
            .mockImplementation(send as never);
    const ok = {
        Credentials: {
            AccessKeyId: 'a',
            SecretAccessKey: 's',
            SessionToken: 't',
        },
    };
    const run = async (profile: never, signal?: AbortSignal) => {
        jest.useFakeTimers();
        try {
            const p = readAccount(profile, { signal });
            await jest.advanceTimersByTimeAsync(4000);
            return await p;
        } finally {
            jest.useRealTimers();
        }
    };

    it('blames Kodus, not AWS, when our address is not public HTTPS, and never calls STS', async () => {
        mockAws({});
        const send = sts(() => ok);
        const report = await run(
            withToken(async () => {
                throw new CloudIssuerAddressError('private detail');
            }),
        );
        expect(report.signIn).toEqual({
            error: 'CloudIssuerAddressError',
            cause: 'kodus-address',
            stage: 'kodus',
        });
        expect(send).not.toHaveBeenCalled();
        expect(JSON.stringify(report)).not.toContain('private detail');
    });

    it('names a secret store that does not answer as kodus-signer and retries it once', async () => {
        mockAws({});
        const issue = jest
            .fn()
            .mockRejectedValue(new CloudSignerUnavailableError('x'));
        const send = sts(() => ok);
        const report = await run(withToken(issue));
        expect(report.signIn).toMatchObject({
            cause: 'kodus-signer',
            stage: 'kodus',
            retried: true,
        });
        expect(issue).toHaveBeenCalledTimes(2);
        expect(send).not.toHaveBeenCalled();
    });

    it('retries a throttled sign-in once and reads on when the second try works', async () => {
        mockAws({});
        const send = sts(
            jest
                .fn()
                .mockRejectedValueOnce(named('ThrottlingException'))
                .mockResolvedValue(ok),
        );
        const report = await run(aws({ threats: true }));
        expect(report.signIn).toBeUndefined();
        expect(send).toHaveBeenCalledTimes(2);
    });

    it('says AWS was unavailable after two failed tries, with exactly two STS calls', async () => {
        mockAws({});
        const send = sts(() => {
            throw Object.assign(new Error('busy'), {
                name: 'ServiceUnavailable',
                $metadata: { httpStatusCode: 503 },
            });
        });
        const report = await run(aws({ threats: true }));
        expect(report.signIn).toEqual({
            error: 'ServiceUnavailable',
            cause: 'aws-unavailable',
            stage: 'aws',
            retried: true,
        });
        expect(send).toHaveBeenCalledTimes(2);
    });

    it('does not retry a refusal', async () => {
        mockAws({});
        const send = sts(() => {
            throw named('AccessDenied');
        });
        const report = await run(aws({ threats: true }));
        expect(report.signIn).toMatchObject({ cause: 'trust-denied' });
        expect(report.signIn).not.toHaveProperty('retried');
        expect(send).toHaveBeenCalledTimes(1);
    });

    it('does not retry a read that was cancelled', async () => {
        mockAws({});
        const send = sts(() => {
            throw named('ThrottlingException');
        });
        const controller = new AbortController();
        controller.abort();
        const report = await run(aws({ threats: true }), controller.signal);
        expect(send.mock.calls.length).toBeLessThanOrEqual(1);
        expect(report.signIn).not.toHaveProperty('retried');
    });

    it('shows the failed row with the error, the stage and the region', () => {
        const summary = accountSummary(aws({ threats: true }), {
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
        expect(summary).toMatchObject({
            status: 'failed',
            cause: 'kodus-address',
            error: 'CloudIssuerAddressError',
            stage: 'kodus',
            coverage: { region: 'us-east-1' },
        });
    });
});

describe('bucket settings', () => {
    const s3 = (
        answers: Record<string, unknown>,
        calls: string[] = [],
    ): never =>
        ({
            send: async (command: Command) => {
                const name = command.constructor.name.replace(/Command$/, '');
                calls.push(name);
                const answer = answers[name];
                if (answer instanceof Error) throw answer;
                return answer ?? {};
            },
        }) as never;
    const open = {
        GetBucketPolicyStatus: { PolicyStatus: { IsPublic: true } },
        GetBucketVersioning: { Status: 'Enabled' },
        GetBucketLogging: { LoggingEnabled: {} },
        GetBucketEncryption: {},
    };
    const run = (
        answers: Record<string, unknown>,
        account?: 'restricts' | 'open' | 'not read',
        calls: string[] = [],
    ) =>
        checkBucket(
            s3({ ...open, ...answers }, calls),
            'b',
            '123456789012',
            new AbortController().signal,
            account,
        );
    const titles = (r: { findings: { severity: string; title: string }[] }) =>
        r.findings.map((f) => [f.severity, f.title]);

    it('says a public policy blocked by Block Public Access is low', async () => {
        const r = await run({
            GetPublicAccessBlock: {
                PublicAccessBlockConfiguration: { RestrictPublicBuckets: true },
            },
        });
        expect(titles(r)).toEqual([
            ['low', 'Public by policy, blocked by Block Public Access'],
        ]);
    });

    it('calls a public policy critical only when the bucket and the account both read open', async () => {
        const calls: string[] = [];
        const r = await run(
            {
                GetPublicAccessBlock: {
                    PublicAccessBlockConfiguration: {
                        RestrictPublicBuckets: false,
                    },
                },
            },
            'open',
            calls,
        );
        expect(titles(r)).toEqual([['critical', 'Bucket is public']]);
        expect(r.findings[0].detail).toBe(
            'Its bucket policy grants access to anyone and Block Public Access does not block it. ACLs were not read.',
        );
        // The role has no ACL grant: it is never asked.
        expect(calls).not.toContain('GetBucketAcl');
    });

    it('says high, never critical, when Block Public Access was refused or the account level was not read', async () => {
        const denied = await run({
            GetPublicAccessBlock: named('AccessDenied'),
        });
        expect(titles(denied)).toEqual([
            ['high', 'Public by policy; Block Public Access not read'],
        ]);
        expect(denied.blockRead).toBe('not read');
        const noAccount = await run({
            GetPublicAccessBlock: {
                PublicAccessBlockConfiguration: {
                    RestrictPublicBuckets: false,
                },
            },
        });
        expect(titles(noAccount)[0][0]).toBe('high');
    });

    it('treats a missing default encryption as an answer, with no finding', async () => {
        const r = await run({
            GetBucketPolicyStatus: named('NoSuchBucketPolicy'),
            GetBucketEncryption: named(
                'ServerSideEncryptionConfigurationNotFoundError',
            ),
        });
        expect(r.findings).toEqual([]);
        expect(r.missing).toEqual([]);
        const refused = await run({
            GetBucketPolicyStatus: named('NoSuchBucketPolicy'),
            GetBucketEncryption: named('AccessDenied'),
        });
        expect(refused.missing).toEqual(['encryption']);
    });

    it('groups a setting that is off on many buckets into one finding that keeps the old ids', () => {
        const buckets = Array.from(
            { length: 60 },
            (_, i) => 'b' + String(i).padStart(2, '0'),
        );
        const per = buckets.map((resource) => ({
            module: 'posture' as const,
            severity: 'medium' as const,
            title: 'Versioning is off',
            resource,
            source: 'S3' as const,
            kind: 'hygiene' as const,
            detail: 'A deleted or overwritten object cannot be recovered.',
            fix: {
                text: 'Turn on versioning.',
                command: 'aws s3api x ' + resource,
            },
        }));
        const other = {
            module: 'posture' as const,
            severity: 'critical' as const,
            title: 'Bucket is public',
            resource: 'open',
            source: 'S3' as const,
            kind: 'exposure' as const,
        };
        const grouped = groupBucketFindings([...per, other]);
        expect(grouped).toHaveLength(2);
        const g = grouped.find((f) => f.title === 'Versioning is off')!;
        expect(g.resource).toBe('60 buckets');
        expect(g.resources).toEqual(buckets);
        expect(g.fix?.command).toBeUndefined();
        const before = per.map((f) => findingIds('Prod', f)[0]);
        expect(findingIds('Prod', g)).toEqual(before);
        // The cap keeps the other findings: 40 rows used to fill it.
        const summary = accountSummary(aws({}), {
            checkedAt: 'now',
            modules: { posture: 'read' },
            findings: [...per, other],
        });
        // 60 rows used to fill the cap of 50 and push the public bucket out.
        expect(summary.findings.map((f) => f.title)).toEqual([
            'Versioning is off',
            'Bucket is public',
        ]);
        expect(summary.total).toBe(61);
    });
});

it('calls an account partly read when a refused module had already found a problem', () => {
    const summary = accountSummary(aws({}), {
        checkedAt: 'now',
        modules: { governance: 'denied' },
        findings: [
            {
                module: 'governance',
                severity: 'critical',
                kind: 'account',
                title: 'Root user has no MFA',
                resource: 'root',
                source: 'IAM',
            },
        ],
    });
    expect(summary.status).toBe('partial');
    expect(summary.findings).toHaveLength(1);
});

it('keeps no person of a grouped finding in what the agents read', () => {
    const summary = accountSummary(aws({}), {
        checkedAt: 'now',
        modules: { governance: 'read' },
        findings: [
            {
                module: 'governance',
                severity: 'high',
                kind: 'account',
                title: 'Basic role granted to people',
                resource: '2 members',
                resources: [
                    'user:alice@example.com · roles/editor',
                    'group:ops · roles/editor',
                ],
                source: 'Google Cloud',
            },
        ],
    });
    expect(JSON.stringify(summary)).not.toContain('alice');
    expect(summary.findings[0].resources).toEqual([
        'user:(a person) · roles/editor',
        'group:ops · roles/editor',
    ]);
});

it.each([
    ['drops the row Security Hub has for a setting read in full', undefined, 0],
    ['keeps it when the instances were not all read', 'more', 1],
])('%s', async (_, NextToken, kept) => {
    mockAws({
        'S3Client.ListBuckets': () => ({ Buckets: [] }),
        'SecurityHubClient.GetFindings': () => ({
            Findings: [
                {
                    Title: 'EC2 instances should use Instance Metadata Service Version 2 (IMDSv2)',
                    Severity: { Label: 'HIGH' },
                    Resources: [{ Id: 'i-1' }],
                    ProductName: 'Security Hub',
                },
            ],
        }),
    });
    jest.spyOn(EC2Client.prototype, 'send').mockImplementation((async (
        command: Command,
    ) =>
        command.constructor.name === 'DescribeRegionsCommand'
            ? { Regions: [{ RegionName: 'us-east-1' }] }
            : { Reservations: [], NextToken }) as never);
    const report = await readAccount(aws({ threats: true, instances: true }));
    expect(report.modules).toMatchObject({
        threats: 'read',
        instances: 'read',
    });
    expect(report.findings.some((f) => /IMDSv2/.test(f.title))).toBe(!!kept);
});
