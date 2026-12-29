import { CloudTrailClient } from '@aws-sdk/client-cloudtrail';
import { EC2Client } from '@aws-sdk/client-ec2';
import { GuardDutyClient } from '@aws-sdk/client-guardduty';
import { IAMClient } from '@aws-sdk/client-iam';
import { cloudNews } from '../domain/cloud-news';
import { cloudGroupCopy, cloudOrder } from '../domain/cloud-groups';
import { outsideTrust } from '../domain/role-trust';
import type { AccountReport } from './cloud-account';
import { access } from './cloud-access';
import { network, openings } from './cloud-network';

const credentials = { accessKeyId: 'x', secretAccessKey: 'y' };
const signal = () => new AbortController().signal;
const ACCOUNT = '123456789012';
const report = (): AccountReport => ({
    checkedAt: '',
    modules: {},
    findings: [],
});
const denied = Object.assign(new Error('no'), { name: 'AccessDenied' });
const named = (name: string) => Object.assign(new Error(name), { name });
/** Answers by command name; a function gets the input. */
const answer = (client: { prototype: any }, by: Record<string, any>) =>
    jest.spyOn(client.prototype, 'send').mockImplementation(async (c: any) => {
        const a = by[c.constructor.name.replace(/Command$/, '')];
        const r = typeof a === 'function' ? a(c.input) : a;
        if (r instanceof Error) throw r;
        return r ?? {};
    });
afterEach(() => jest.restoreAllMocks());

const world = (from: number, to = from, IpProtocol = 'tcp') => ({
    IpProtocol,
    FromPort: from,
    ToPort: to,
    IpRanges: [{ CidrIp: '0.0.0.0/0' }],
});

describe('openings', () => {
    it('says nothing of web and application ports', () => {
        expect([...openings([world(443), world(80), world(8080)])]).toEqual([]);
    });
    it('reads ranges, every-port rules and only what is open to everyone', () => {
        expect([...openings([world(20, 25)])]).toEqual(['login']);
        expect([...openings([world(5432)])]).toEqual(['service']);
        expect([...openings([world(0, 65535)])]).toEqual(['all']);
        expect([...openings([{ ...world(0), IpProtocol: '-1' }])]).toEqual([
            'all',
        ]);
        expect([
            ...openings([
                { ...world(22), IpRanges: [{ CidrIp: '10.0.0.0/8' }] },
            ]),
        ]).toEqual([]);
    });
});

describe('network', () => {
    const ec2 = (over: Record<string, any> = {}) =>
        answer(EC2Client, {
            DescribeRegions: { Regions: [{ RegionName: 'us-east-1' }] },
            DescribeNetworkInterfaces: (i: any) =>
                i.Filters[0].Name === 'association.public-ip'
                    ? {
                          NetworkInterfaces: [
                              {
                                  NetworkInterfaceId: 'eni-1',
                                  Attachment: { InstanceId: 'i-1' },
                                  Groups: [{ GroupId: 'sg-ssh' }],
                              },
                              {
                                  NetworkInterfaceId: 'eni-db',
                                  Description: 'RDSNetworkInterface',
                                  Groups: [{ GroupId: 'sg-db' }],
                              },
                              {
                                  NetworkInterfaceId: 'eni-lb',
                                  RequesterId: 'amazon-elb',
                                  Groups: [{ GroupId: 'sg-ssh' }],
                              },
                          ],
                      }
                    : {},
            DescribeSecurityGroups: (i: any) =>
                i.Filters[0].Name === 'ip-permission.cidr'
                    ? {
                          SecurityGroups: [
                              { GroupId: 'sg-ssh', IpPermissions: [world(22)] },
                              {
                                  GroupId: 'sg-db',
                                  IpPermissions: [world(6000)],
                              },
                              {
                                  GroupId: 'sg-idle',
                                  IpPermissions: [world(3306)],
                              },
                              {
                                  GroupId: 'sg-web',
                                  IpPermissions: [world(443)],
                              },
                          ],
                      }
                    : {},
            DescribeSnapshots: { Snapshots: [{ SnapshotId: 'snap-1' }] },
            ...over,
        });

    it('calls exposed only what has a public address and an open rule', async () => {
        ec2();
        const r = report();
        await network('us-east-1', credentials, signal(), r);
        expect(r.modules.network).toBe('read');
        expect(r.findings.map((f) => [f.kind, f.severity, f.resource])).toEqual(
            [
                ['exposure', 'critical', 'eni-db (us-east-1)'],
                ['exposure', 'high', 'i-1 (us-east-1)'],
                ['account', 'low', 'sg-idle (us-east-1)'],
                ['exposure', 'critical', 'snap-1 (us-east-1)'],
            ],
        );
    });

    it('asks only for the snapshots of this account that everyone can copy', async () => {
        const send = ec2();
        await network('us-east-1', credentials, signal(), report());
        const asked = send.mock.calls
            .map(([c]: any) => c)
            .find((c) => c.constructor.name === 'DescribeSnapshotsCommand');
        expect(asked.input).toMatchObject({
            OwnerIds: ['self'],
            RestorableByUserIds: ['all'],
        });
    });

    it('is denied, not clean, when no region answers', async () => {
        ec2({ DescribeSecurityGroups: denied });
        const r = report();
        await network('us-east-1', credentials, signal(), r);
        expect(r.modules.network).toBe('denied');
        expect(r.findings).toEqual([]);
    });

    it('names the region that did not answer', async () => {
        let n = 0;
        ec2({
            DescribeRegions: {
                Regions: [{ RegionName: 'us-east-1' }, { RegionName: 'x-1' }],
            },
            DescribeImages: () => (n++ ? denied : {}),
        });
        const r = report();
        await network('us-east-1', credentials, signal(), r);
        expect(r.network?.notRead).toEqual(['x-1']);
    });
});

const trust = (Principal: unknown, Condition?: unknown) =>
    encodeURIComponent(
        JSON.stringify({
            Statement: { Effect: 'Allow', Principal, Condition },
        }),
    );
const GH = {
    Federated: `arn:aws:iam::${ACCOUNT}:oidc-provider/token.actions.githubusercontent.com`,
};
const claim = (name: string, v: string | string[]) => ({
    [`token.actions.githubusercontent.com:${name}`]: v,
});
const sub = (v: string, op = 'StringLike') => ({
    [op]: { 'token.actions.githubusercontent.com:sub': v },
});

describe('outsideTrust', () => {
    it.each([
        ['services', { Service: 'ec2.amazonaws.com' }, undefined, []],
        ['itself', { AWS: `arn:aws:iam::${ACCOUNT}:root` }, undefined, []],
        ['everyone', '*', undefined, ['anyone']],
        [
            'an organization',
            { AWS: '*' },
            { StringEquals: { 'aws:PrincipalOrgID': 'o-1' } },
            [],
        ],
        [
            'everyone but an organization',
            { AWS: '*' },
            { StringNotEquals: { 'aws:PrincipalOrgID': 'o-1' } },
            ['anyone-conditioned'],
        ],
        [
            'another account',
            { AWS: 'arn:aws:iam::999999999999:root' },
            undefined,
            ['other-account'],
        ],
        [
            'a vendor with an external id',
            { AWS: '999999999999' },
            { StringEquals: { 'sts:ExternalId': 'e' } },
            ['other-account-conditioned'],
        ],
        ['GitHub with no repository', GH, undefined, ['github-any']],
        ['GitHub with a wildcard', GH, sub('repo:*'), ['github-any']],
        ['a GitHub organization', GH, sub('repo:org/*'), ['github-owner']],
        ['one repository', GH, sub('repo:org/app:*'), []],
        [
            'a negated subject',
            GH,
            sub('repo:org/app:*', 'StringNotLike'),
            ['github-any'],
        ],
        [
            'every repository of an owner, by its claim',
            GH,
            { StringLike: claim('repository', 'org/*') },
            ['github-owner'],
        ],
        [
            'an owner, by its claim',
            GH,
            { StringEquals: claim('repository_owner', 'org') },
            ['github-owner'],
        ],
        [
            'one repository or any other',
            GH,
            { StringLike: claim('repository', ['org/app', '*']) },
            ['github-any'],
        ],
        ['owners by a pattern', GH, sub('repo:org*/app:*'), ['github-any']],
        [
            'one repository of a wide subject',
            GH,
            {
                StringLike: {
                    ...claim('sub', 'repo:org/*'),
                    ...claim('repository', 'org/app'),
                },
            },
            [],
        ],
        [
            'an organization or anyone',
            { AWS: '*' },
            { StringLike: { 'aws:PrincipalOrgID': ['o-1', '*'] } },
            ['anyone-conditioned'],
        ],
        [
            'a role name in any account',
            { AWS: '*' },
            { ArnLike: { 'aws:PrincipalArn': 'arn:aws:iam::*:role/deploy' } },
            ['anyone-conditioned'],
        ],
        [
            'the roles of one account',
            { AWS: '*' },
            {
                ArnLike: {
                    'aws:PrincipalArn': 'arn:aws:iam::999999999999:role/*',
                },
            },
            [],
        ],
    ])('reads trust in %s', (_, principal, condition, expected) => {
        expect([...outsideTrust(trust(principal, condition), ACCOUNT)]).toEqual(
            expected,
        );
    });
});

describe('access', () => {
    const now = Date.parse('2026-12-22T00:00:00Z');
    const day = (n: number) => new Date(now - n * 86_400_000);
    const iam = {
        ListRoles: {
            Roles: [
                { RoleName: 'open', AssumeRolePolicyDocument: trust('*') },
                {
                    RoleName: 'aws',
                    Path: '/aws-reserved/sso/',
                    AssumeRolePolicyDocument: trust('*'),
                },
            ],
        },
        ListUsers: {
            Users: [{ UserName: 'person' }, { UserName: 'robot' }],
        },
        GetLoginProfile: (i: any) =>
            i.UserName === 'person' ? {} : named('NoSuchEntityException'),
        ListMFADevices: { MFADevices: [] },
        ListAccessKeys: (i: any) => ({
            AccessKeyMetadata:
                i.UserName === 'robot'
                    ? [
                          {
                              AccessKeyId: 'KEYID',
                              Status: 'Active',
                              CreateDate: day(400),
                          },
                      ]
                    : [
                          {
                              AccessKeyId: 'NEW',
                              Status: 'Active',
                              CreateDate: day(3),
                          },
                      ],
        }),
        GetAccessKeyLastUsed: {
            AccessKeyLastUsed: { LastUsedDate: day(200) },
        },
    };
    const run = async () => {
        const r = report();
        await access('us-east-1', ACCOUNT, credentials, signal(), r, now);
        return r;
    };

    it('finds open roles, missing second factors, forgotten keys and alarms that are off', async () => {
        answer(IAMClient, iam);
        answer(CloudTrailClient, { DescribeTrails: { trailList: [] } });
        answer(GuardDutyClient, { ListDetectors: { DetectorIds: [] } });
        const r = await run();
        expect(r.findings.map((f) => f.resource).sort()).toEqual([
            'role/open',
            'us-east-1',
            'us-east-1',
            'user/person',
            'user/robot',
        ]);
        // Never the id of a key.
        expect(JSON.stringify(r)).not.toContain('KEYID');
    });

    it('stays quiet when a trail records and GuardDuty is on', async () => {
        answer(IAMClient, {});
        answer(CloudTrailClient, {
            DescribeTrails: { trailList: [{ TrailARN: 'a' }] },
            GetTrailStatus: { IsLogging: true },
        });
        answer(GuardDutyClient, {
            ListDetectors: { DetectorIds: ['d'] },
            GetDetector: { Status: 'ENABLED' },
        });
        const r = await run();
        expect(r.findings).toEqual([]);
        expect(r.access?.notRead).toEqual([]);
    });

    it('names the part that did not answer and claims nothing about it', async () => {
        answer(IAMClient, iam);
        answer(CloudTrailClient, {
            DescribeTrails: { trailList: [{ TrailARN: 'a' }] },
            GetTrailStatus: denied,
        });
        answer(GuardDutyClient, {});
        const r = await run();
        expect(r.access?.notRead).toEqual(['alarms']);
        expect(r.findings.some((f) => f.resource === 'us-east-1')).toBe(false);
    });
});

describe('what the screen says of them', () => {
    it('never puts Kodus’s own read in Security Hub’s mouth', () => {
        const copy = cloudGroupCopy({
            kind: 'exposure',
            title: 'Roles that anyone with an AWS account can use',
            origin: 'IAM',
            detail: 'The trust policy lets everyone in.',
            fixText: 'Name the accounts.',
            count: 1,
        });
        expect(copy.meaning).toBe('The trust policy lets everyone in.');
    });
    it('does not order an unused rule as if it were open today', () => {
        expect(
            cloudOrder({
                kind: 'account',
                severity: 'low',
                title: 'Open security group rules not in use yet',
                origin: 'EC2',
                count: 1,
            }).tier,
        ).toBe(4);
    });
});

describe('cloudNews', () => {
    const at = (
        findings: any[],
        modules: any = { network: 'read' },
        coverage: any = {},
    ) => ({
        accounts: [
            {
                connectionId: 'c',
                name: 'prod',
                status: 'read',
                total: findings.length,
                modules,
                coverage,
                findings,
            },
        ],
    });
    const f = (resource: string, title = 'Remote login') => ({
        module: 'network',
        kind: 'exposure',
        severity: 'high',
        title,
        resource,
    });

    it('treats the first read as a picture, not as news', () => {
        expect(cloudNews(at([f('i-1')]), [])).toBe(0);
        expect(cloudNews(at([f('i-1')]), [at([], { posture: 'read' })])).toBe(
            0,
        );
    });
    it('counts a new check even when another one was fixed', () => {
        expect(cloudNews(at([f('i-1', 'Public disk')]), [at([f('i-1')])])).toBe(
            1,
        );
    });
    it('counts more resources, not new names', () => {
        expect(cloudNews(at([f('i-2')]), [at([f('i-1')])])).toBe(0);
        expect(cloudNews(at([f('3 servers')]), [at([f('2 servers')])])).toBe(1);
    });
    it('looks past a failed or partial read, so nothing old is announced', () => {
        const failed = at([], { network: 'failed' });
        const cut = at([], undefined, { network: { notRead: ['x-1'] } });
        expect(cloudNews(at([f('i-1')]), [failed, cut, at([f('i-1')])])).toBe(
            0,
        );
    });
    it('compares a module the report kept whole, whatever another one left out', () => {
        const before = at([f('i-1')]);
        const [account] = before.accounts;
        const cut = (severeLeftOut: string[]) => ({
            accounts: [{ ...account, total: 900, severeLeftOut }],
        });
        const now = at([f('i-1'), f('i-1', 'Public disk')]);
        expect(cloudNews(now, [cut(['threats'])])).toBe(1);
        expect(cloudNews(now, [cut(['network'])])).toBe(0);
    });
    it('ignores what is not serious', () => {
        expect(
            cloudNews(at([{ ...f('i-1'), severity: 'low' }]), [at([])]),
        ).toBe(0);
    });
});
