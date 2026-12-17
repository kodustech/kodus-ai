import { STSClient } from '@aws-sdk/client-sts';
import { S3Client } from '@aws-sdk/client-s3';
import { SecurityHubClient } from '@aws-sdk/client-securityhub';
import { GuardDutyClient } from '@aws-sdk/client-guardduty';
import { CostExplorerClient } from '@aws-sdk/client-cost-explorer';
import { readAccount, untrusted, type AccountReport } from './cloud-account';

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
    for (const client of [
        S3Client,
        SecurityHubClient,
        GuardDutyClient,
        CostExplorerClient,
    ])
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
        truncated: false,
    });
    expect(
        report.findings.map((f) => [f.severity, f.title, f.resource]),
    ).toEqual([
        ['critical', 'Bucket is public', 'open'],
        ['medium', 'Default encryption is off', 'open'],
        ['medium', 'Versioning is off', 'open'],
        ['low', 'Access logging is off', 'open'],
    ]);
});

it('reports a module the cloud refuses as denied, never as clean', async () => {
    const calls = mockAws({});
    const report = await readAccount(aws({ threats: true, cost: true }));
    expect(report.modules).toEqual({
        posture: 'denied',
        threats: 'denied',
        cost: 'denied',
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
    const report = await readAccount(aws({ threats: true, cost: true }));
    expect(report.signIn).toEqual({ error: 'InvalidIdentityToken' });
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
    expect(hub.threats).toEqual({ source: 'Security Hub' });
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
        kind: 'exposure',
        fix: {
            text: 'Remove the 0.0.0.0/0 rule.',
            url: 'https://docs.aws.amazon.com/console/securityhub/EC2.19/remediation',
        },
    });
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
    expect(gd.threats).toEqual({ source: 'GuardDuty' });
    expect(gd.findings[0]).toMatchObject({
        severity: 'high',
        source: 'GuardDuty',
        kind: 'threat',
    });
});

it('reads cost per service, credits apart, and anomalies once a day', async () => {
    const calls = mockAws({
        'S3Client.ListBuckets': () => ({ Buckets: [] }),
        'CostExplorerClient.GetCostAndUsage': () => ({
            ResultsByTime: [
                {
                    Groups: [
                        {
                            Keys: ['Amazon EC2'],
                            Metrics: {
                                UnblendedCost: {
                                    Amount: '120.456',
                                    Unit: 'USD',
                                },
                            },
                        },
                        {
                            Keys: ['Amazon S3', 'Usage'],
                            Metrics: {
                                UnblendedCost: { Amount: '3.1', Unit: 'USD' },
                            },
                        },
                        {
                            Keys: ['Amazon EC2', 'Credit'],
                            Metrics: {
                                UnblendedCost: {
                                    Amount: '-120.456',
                                    Unit: 'USD',
                                },
                            },
                        },
                    ],
                },
            ],
        }),
        'CostExplorerClient.GetAnomalies': () => ({
            Anomalies: [
                {
                    AnomalyStartDate: '2026-12-10',
                    Impact: { TotalImpact: 250 },
                    RootCauses: [
                        { Service: 'Amazon EC2', Region: 'us-east-1' },
                    ],
                },
            ],
        }),
    });
    const first = await readAccount(aws({ cost: true }));
    expect(first.cost).toMatchObject({
        total: 123.56,
        credits: -120.46,
        billed: 3.1,
        unit: 'USD',
        services: [
            { name: 'Amazon EC2', amount: 120.46 },
            { name: 'Amazon S3', amount: 3.1 },
        ],
        anomalies: 1,
    });
    expect(first.findings).toMatchObject([
        {
            module: 'cost',
            severity: 'medium',
            title: 'Cost anomaly: Amazon EC2',
        },
    ]);
    const ceCalls = () =>
        calls.filter((c) => c === 'GetCostAndUsage' || c === 'GetAnomalies')
            .length;
    expect(ceCalls()).toBe(2);
    const again = await readAccount(aws({ cost: true }), { previous: first });
    expect(ceCalls()).toBe(2);
    expect(again.cost).toEqual(first.cost);
    expect(again.findings).toEqual(first.findings);
    const stale: AccountReport = {
        ...first,
        costReadAt: new Date(Date.now() - 25 * 3_600_000).toISOString(),
    };
    await readAccount(aws({ cost: true }), { previous: stale });
    expect(ceCalls()).toBe(4);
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
