import { STSClient } from '@aws-sdk/client-sts';
import { S3Client } from '@aws-sdk/client-s3';
import { IAMClient } from '@aws-sdk/client-iam';
import { cloudConfig, modulesOf } from '../domain/cloud-connection';
import { awsPolicies } from './cloud-onboarding';
import { readAccount } from './cloud-account';
import { checkModules } from './cloud-modules';

const ACCOUNT = '123456789012';
const config = (modules?: Record<string, boolean>) =>
    cloudConfig.parse({
        provider: 'aws',
        name: 'Prod',
        region: 'us-east-1',
        roleArn: 'arn:aws:iam::' + ACCOUNT + ':role/kodus-x',
        buckets: [],
        ...(modules ? { modules } : {}),
    });
const profile = (modules: Record<string, boolean>) =>
    ({
        ...config(modules),
        id: 'c_' + 'a'.repeat(32),
        issueAssertion: async () => 'jwt',
    }) as never;
const named = (name: string) => Object.assign(new Error(name), { name });
type Command = { constructor: { name: string }; input: unknown };

function mockAws(iam: Record<string, (input: never) => unknown>) {
    const calls: string[] = [];
    jest.spyOn(STSClient.prototype, 'send').mockImplementation(async () => ({
        Credentials: {
            AccessKeyId: 'a',
            SecretAccessKey: 's',
            SessionToken: 't',
        },
    }));
    jest.spyOn(S3Client.prototype, 'send').mockImplementation((async (
        command: Command,
    ) => {
        if (command.constructor.name === 'ListBucketsCommand')
            return { Buckets: [] };
        throw named('AccessDenied');
    }) as never);
    jest.spyOn(IAMClient.prototype, 'send').mockImplementation((async (
        command: Command,
    ) => {
        const name = command.constructor.name.replace(/Command$/, '');
        calls.push(name);
        const handler = iam[name];
        if (!handler) throw named('AccessDenied');
        return handler(command.input as never);
    }) as never);
    return calls;
}
afterEach(() => jest.restoreAllMocks());

describe('the Governance grant', () => {
    it('is off unless asked for, and then grants only read calls', () => {
        expect(modulesOf(config())).not.toContain('governance');
        expect(
            awsPolicies(config() as never).map((p) => p.PolicyName),
        ).not.toContain('Governance');

        const policy = awsPolicies(config({ governance: true }) as never).find(
            (p) => p.PolicyName === 'Governance',
        );
        expect(policy?.PolicyDocument.Statement).toEqual([
            {
                Effect: 'Allow',
                Action: [
                    'iam:GetAccountSummary',
                    'iam:GetAccountPasswordPolicy',
                ],
                Resource: '*',
            },
            {
                Effect: 'Allow',
                Action: ['iam:ListEntitiesForPolicy'],
                Resource: 'arn:aws:iam::aws:policy/AdministratorAccess',
            },
        ]);
        const actions = (
            policy?.PolicyDocument.Statement as { Action: string[] }[]
        ).flatMap((s) => s.Action);
        expect(actions.filter((a) => !/^iam:(Get|List)/.test(a))).toEqual([]);
        // A credential report is created in the customer's account: never asked for.
        expect(actions).not.toContain('iam:GenerateCredentialReport');
    });
});

describe('the governance read', () => {
    it('reports the root user, the password policy and standing admin grants', async () => {
        mockAws({
            GetAccountSummary: () => ({
                SummaryMap: {
                    AccountMFAEnabled: 0,
                    AccountAccessKeysPresent: 1,
                    AccountPasswordPresent: 1,
                },
            }),
            GetAccountPasswordPolicy: () => {
                throw named('NoSuchEntityException');
            },
            ListEntitiesForPolicy: (input: { Marker?: string }) =>
                input.Marker
                    ? { PolicyGroups: [{ GroupName: 'ops' }] }
                    : {
                          PolicyUsers: [{ UserName: 'deploy-bot' }],
                          IsTruncated: true,
                          Marker: 'next',
                      },
        });
        const report = await readAccount(profile({ governance: true }));
        expect(report.modules.governance).toBe('read');
        const governance = report.findings.filter(
            (f) => f.module === 'governance',
        );
        expect(
            governance.map((f) => [f.severity, f.title, f.resource]),
        ).toEqual([
            ['critical', 'Root user has no MFA', 'root'],
            ['critical', 'Root user has an access key', 'root'],
            ['high', 'AdministratorAccess held directly', 'user/deploy-bot'],
            ['high', 'AdministratorAccess held directly', 'group/ops'],
            ['medium', 'No password policy', 'account'],
        ]);
        expect(
            governance.every((f) => f.source === 'IAM' && f.kind === 'account'),
        ).toBe(true);
    });

    it('says nothing of a root user with MFA and no key, or of a strong policy', async () => {
        mockAws({
            GetAccountSummary: () => ({
                SummaryMap: {
                    AccountMFAEnabled: 1,
                    AccountAccessKeysPresent: 0,
                    AccountPasswordPresent: 1,
                },
            }),
            GetAccountPasswordPolicy: () => ({
                PasswordPolicy: { MinimumPasswordLength: 16 },
            }),
            ListEntitiesForPolicy: () => ({
                PolicyRoles: [{ RoleName: 'AWSReservedSSO_Admin' }],
            }),
        });
        const report = await readAccount(profile({ governance: true }));
        expect(report.modules.governance).toBe('read');
        expect(report.findings).toEqual([]);
    });

    it('flags a password policy shorter than 14 characters', async () => {
        mockAws({
            GetAccountSummary: () => ({ SummaryMap: {} }),
            GetAccountPasswordPolicy: () => ({
                PasswordPolicy: { MinimumPasswordLength: 8 },
            }),
            ListEntitiesForPolicy: () => ({}),
        });
        const report = await readAccount(profile({ governance: true }));
        expect(report.findings.map((f) => [f.title, f.detail])).toEqual([
            [
                'Password policy allows short passwords',
                'IAM user passwords may have 8 characters. CIS AWS 1.8.',
            ],
        ]);
    });

    it('sets every option when a policy exists, so AWS does not reset the ones left out', async () => {
        mockAws({
            GetAccountSummary: () => ({ SummaryMap: {} }),
            GetAccountPasswordPolicy: () => ({
                PasswordPolicy: {
                    MinimumPasswordLength: 8,
                    RequireSymbols: true,
                    RequireNumbers: true,
                    RequireUppercaseCharacters: false,
                    RequireLowercaseCharacters: true,
                    AllowUsersToChangePassword: true,
                    ExpirePasswords: true,
                    MaxPasswordAge: 90,
                    HardExpiry: false,
                    PasswordReusePrevention: 5,
                },
            }),
            ListEntitiesForPolicy: () => ({}),
        });
        const report = await readAccount(profile({ governance: true }));
        const fix = report.findings[0].fix;
        const command = fix?.command ?? '';
        for (const part of [
            '--minimum-password-length 14',
            '--password-reuse-prevention 24',
            '--require-symbols',
            '--require-numbers',
            '--no-require-uppercase-characters',
            '--require-lowercase-characters',
            '--allow-users-to-change-password',
            '--max-password-age 90',
            '--no-hard-expiry',
        ])
            expect(command).toContain(part);
        // Only flags, numbers and the bucket-free fixed words: no read text.
        expect(command).toMatch(
            /^aws iam update-account-password-policy( --[a-z]+(-[a-z]+)*( \d+)?)+$/,
        );
        expect(fix?.text).toContain('get-account-password-policy');
        expect(fix?.text).toContain('Edit password policy');
    });

    it('keeps the two-option command when no policy exists, and says to read first', async () => {
        mockAws({
            GetAccountSummary: () => ({ SummaryMap: {} }),
            GetAccountPasswordPolicy: () => {
                throw named('NoSuchEntityException');
            },
            ListEntitiesForPolicy: () => ({}),
        });
        const report = await readAccount(profile({ governance: true }));
        const fix = report.findings[0].fix;
        expect(fix?.command).toBe(
            'aws iam update-account-password-policy --minimum-password-length 14 --password-reuse-prevention 24',
        );
        expect(fix?.text).toContain('get-account-password-policy');
    });

    it('reports a refused read as not read, never as clean, and keeps what it had found', async () => {
        mockAws({
            GetAccountSummary: () => ({
                SummaryMap: { AccountMFAEnabled: 0, AccountPasswordPresent: 1 },
            }),
            // GetAccountPasswordPolicy and ListEntitiesForPolicy refused.
        });
        const report = await readAccount(profile({ governance: true }));
        expect(report.modules.governance).toBe('denied');
        expect(report.findings.map((f) => f.title)).toEqual([
            'Root user has no MFA',
        ]);
    });

    it('reads nothing from IAM when the module is off', async () => {
        const calls = mockAws({});
        const report = await readAccount(profile({}));
        expect(report.modules.governance).toBeUndefined();
        expect(calls).toEqual([]);
    });

    it('is proven by the account summary when the connection is tested', async () => {
        mockAws({ GetAccountSummary: () => ({ SummaryMap: {} }) });
        expect(
            (await checkModules(profile({ governance: true }))).modules
                .governance,
        ).toBe(true);
        jest.restoreAllMocks();
        mockAws({});
        const refused = await checkModules(profile({ governance: true }));
        expect(refused.modules.governance).toBe(false);
        expect(refused.unanswered).toBeUndefined();
    });

    it('is not called refused when the account did not answer', async () => {
        mockAws({
            GetAccountSummary: () => {
                throw named('ThrottlingException');
            },
        });
        expect(
            (await checkModules(profile({ governance: true }))).unanswered,
        ).toEqual(['governance']);
    });
});

it('still reports a root user without MFA when the account says it has no root password', async () => {
    mockAws({
        GetAccountSummary: () => ({
            SummaryMap: { AccountMFAEnabled: 0, AccountPasswordPresent: 0 },
        }),
        GetAccountPasswordPolicy: () => ({
            PasswordPolicy: { MinimumPasswordLength: 14 },
        }),
        ListEntitiesForPolicy: () => ({}),
    });
    const report = await readAccount(profile({ governance: true }));
    expect(report.findings).toEqual([
        expect.objectContaining({
            severity: 'critical',
            title: 'Root user has no MFA',
            detail: expect.stringContaining('centralized root access'),
        }),
    ]);
});
