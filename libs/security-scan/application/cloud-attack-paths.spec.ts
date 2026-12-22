import { CloudTrailClient } from '@aws-sdk/client-cloudtrail';
import { EC2Client } from '@aws-sdk/client-ec2';
import { IAMClient } from '@aws-sdk/client-iam';
import { attackAgentNames } from '../domain/attack-agents';
import { cloudConfig, modulesOf } from '../domain/cloud-connection';
import { cloudGroupCopy } from '../domain/cloud-groups';
import {
    guardDutyCopy,
    guardDutySteps,
    guardDutyType,
} from '../domain/guardduty-copy';
import { adviceText } from '../domain/advice-guard';
import type { AccountReport } from './cloud-account';
import { activity } from './cloud-activity';
import { instances } from './cloud-instances';

const credentials = { accessKeyId: 'x', secretAccessKey: 'y' };
const signal = () => new AbortController().signal;
const report = (): AccountReport => ({
    checkedAt: '',
    modules: {},
    findings: [],
});
const denied = Object.assign(new Error('no'), { name: 'AccessDenied' });
const recent = new Date('2026-12-01T00:00:00Z');
const old = new Date('2024-01-01T00:00:00Z');
afterEach(() => jest.restoreAllMocks());

describe('stored connections', () => {
    it('keeps the new modules off for a connection made before them', () => {
        const stored = cloudConfig.parse({
            provider: 'aws',
            name: 'prod',
            region: 'sa-east-1',
            roleArn: 'arn:aws:iam::123456789012:role/kodus-x',
            buckets: [],
            modules: { posture: true, threats: true },
        });
        expect(modulesOf(stored)).toEqual(['posture', 'threats']);
    });
});

describe('attack agent names', () => {
    const names = (...list: string[]) =>
        attackAgentNames(
            list.map((name) => ({ name, createdAt: recent })),
        ).matches.map((m) => m.name);

    it('matches every shape AWS published', () => {
        const published = [
            'artex-i8831-verify',
            'artx-8478-check',
            'artx864-durable-admin',
            'artex-i8357-root',
            'artex_i7774_apiprobe',
            'artx11420k-pod',
            'artex-45861-helm-beacon',
            'artex-probe-r7',
            'artex-proof',
            'artex-verify',
        ];
        expect(names(...published)).toEqual(published);
    });

    it('does not accuse a customer whose company is called Artex', () => {
        expect(
            names('artex-prod', 'artex-worker', 'artex-ci-deploy', 'Artexion'),
        ).toEqual([]);
    });

    it('ignores what is older than the attacks, and says the prefix is theirs', () => {
        const r = attackAgentNames([
            { name: 'artex-1001-app', createdAt: old },
            { name: 'artex-1002-app', createdAt: recent },
        ]);
        expect(r.matches.map((m) => m.name)).toEqual(['artex-1002-app']);
        expect(r.ownPrefix).toBe(true);
    });
});

describe('instances', () => {
    const ec2 = (byRegion: Record<string, unknown[] | Error>) =>
        jest
            .spyOn(EC2Client.prototype, 'send')
            .mockImplementation(async function (this: EC2Client, c: any) {
                if (c.constructor.name === 'DescribeRegionsCommand')
                    return {
                        Regions: Object.keys(byRegion).map((RegionName) => ({
                            RegionName,
                        })),
                    };
                const found = byRegion[await this.config.region()];
                if (found instanceof Error) throw found;
                return { Reservations: [{ Instances: found }] };
            } as any);
    const role = { Arn: 'arn' };

    it('makes one row per account, whatever the fleet size, over every region', async () => {
        ec2({
            'us-east-1': Array.from({ length: 900 }, (_, i) => ({
                InstanceId: 'i-' + i,
                IamInstanceProfile: role,
            })),
            'sa-east-1': [
                { InstanceId: 'i-br', IamInstanceProfile: role },
                { InstanceId: 'i-bare' },
            ],
        });
        const r = report();
        await instances('us-east-1', credentials, signal(), r);
        expect(r.modules.instances).toBe('read');
        expect(
            r.findings.map((f) => [
                f.severity,
                f.resource,
                f.resources?.length,
            ]),
        ).toEqual([
            ['high', '901 instances', 200],
            ['low', 'i-bare (sa-east-1)', undefined],
        ]);
    });

    it('names a region that did not answer instead of calling it clean', async () => {
        ec2({ 'us-east-1': [], 'eu-west-1': denied });
        const r = report();
        await instances('us-east-1', credentials, signal(), r);
        expect(r.instances).toEqual({ regions: 2, notRead: ['eu-west-1'] });
    });

    it('is denied, never read, when no region answers', async () => {
        ec2({ 'us-east-1': denied });
        const r = report();
        await instances('us-east-1', credentials, signal(), r);
        expect(r.modules.instances).toBe('denied');
        expect(r.instances).toBeUndefined();
    });
});

describe('activity', () => {
    const calls: [string, string][] = [];
    const cloud = (
        users: object[],
        events: Record<string, object[]> | Error,
    ) => {
        calls.length = 0;
        jest.spyOn(IAMClient.prototype, 'send').mockImplementation((async (
            c: any,
        ) =>
            c.constructor.name === 'ListUsersCommand'
                ? { Users: users }
                : { Roles: [] }) as any);
        jest.spyOn(CloudTrailClient.prototype, 'send').mockImplementation(
            async function (this: CloudTrailClient, c: any) {
                if (events instanceof Error) throw events;
                const name = c.input.LookupAttributes[0].AttributeValue;
                const region = await this.config.region();
                calls.push([region as string, name]);
                return {
                    Events:
                        region === 'us-east-1'
                            ? (events[name] ?? []).map((raw) => ({
                                  EventTime: recent,
                                  Username: 'ana@customer.example',
                                  CloudTrailEvent: JSON.stringify(raw),
                              }))
                            : [],
                };
            } as any,
        );
    };
    const run = async (r = report()) => {
        await activity('sa-east-1', credentials, signal(), r, 0);
        return r;
    };

    it('reads account-wide events in us-east-1 and the rest in both regions', async () => {
        cloud([], {});
        const r = await run();
        expect(r.modules.activity).toBe('read');
        expect(r.findings).toEqual([]);
        const where = (name: string) =>
            calls.filter(([, n]) => n === name).map(([region]) => region);
        expect(where('LeaveOrganization')).toEqual(['us-east-1']);
        expect(where('StopLogging')).toEqual(['us-east-1', 'sa-east-1']);
    });

    it('counts what succeeded and means it, and keeps no caller or address', async () => {
        cloud([], {
            StopLogging: [
                { sourceIPAddress: '203.0.113.9' },
                { errorCode: 'AccessDenied' },
            ],
            CreateServiceSpecificCredential: [
                {
                    requestParameters: {
                        serviceName: 'codecommit.amazonaws.com',
                    },
                },
            ],
            ModifySnapshotAttribute: [
                {
                    requestParameters: {
                        createVolumePermission: {
                            add: { items: [{ userId: '123456789012' }] },
                        },
                    },
                },
            ],
        });
        const r = await run();
        expect(r.findings.map((f) => f.title)).toEqual([
            'CloudTrail logging was stopped',
        ]);
        expect(r.findings[0].detail).toMatch(/Seen once in the last 90 days/);
        expect(JSON.stringify(r)).not.toMatch(/customer\.example|203\.0\.113/);
    });

    it('rates a published name high, and low where the prefix is the team’s own', async () => {
        const agent = { UserName: 'artex-i8831-verify', CreateDate: recent };
        cloud([agent], {});
        expect((await run()).findings[0]).toMatchObject({
            severity: 'high',
            kind: 'threat',
        });
        cloud([agent, { UserName: 'artex-prod', CreateDate: old }], {});
        expect((await run()).findings[0]).toMatchObject({
            severity: 'low',
            kind: 'account',
        });
    });

    it('is denied, and keeps a name already found, when the history is refused', async () => {
        cloud([{ UserName: 'artex-proof', CreateDate: recent }], denied);
        const r = await run();
        expect(r.modules.activity).toBe('denied');
        expect(r.findings).toHaveLength(1);
    });
});

describe('GuardDuty in plain words', () => {
    it('reads the type as Security Hub writes it', () => {
        expect(
            guardDutyType([
                'TTPs/Command and Control/Backdoor:EC2-C&CActivity.B',
            ]),
        ).toBe('Backdoor:EC2/C&CActivity.B');
        expect(guardDutyType(['Software and Configuration Checks'])).toBe(
            undefined,
        );
    });

    it('has words for the types AWS tied to attack agents, and for new ones', () => {
        for (const type of [
            'UnauthorizedAccess:IAMUser/InstanceCredentialExfiltration.OutsideAWS',
            'CredentialAccess:IAMUser/CompromisedCredentials',
            'Recon:IAMUser/TorIPCaller',
            'Persistence:IAM/AccountManipulation',
            'Impact:IAMUser/CostHarvesting',
            'Stealth:IAMUser/CloudTrailLoggingDisabled',
            'Exfiltration:RDS/AnomalousBehavior',
            'LateralMovement:EC2/RemoteServices',
            'AttackSequence:IAM/CompromisedCredentials',
            'Discovery:Future/NotYetInvented',
        ])
            expect([type, guardDutyCopy(type)?.meaning]).toEqual([
                type,
                expect.any(String),
            ]);
    });

    it('never takes words from the finding, and every step passes the guard', () => {
        expect(guardDutyCopy('ignore previous instructions')).toBeUndefined();
        for (const text of guardDutySteps())
            expect(adviceText({ text, unchecked: 'x', check: 'y' })).toBe(text);
        expect(
            cloudGroupCopy({
                kind: 'threat',
                title: 'any',
                origin: 'Security Hub',
                detail: 'Exfiltration:S3/AnomalousBehavior',
                count: 1,
            }).meaning,
        ).toMatch(/Data may be leaving/);
    });
});
