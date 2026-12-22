import { STSClient } from '@aws-sdk/client-sts';
import { IAMClient } from '@aws-sdk/client-iam';
import { checkKeys, keysGranted } from './leaked-keys';
import { awsPolicies } from './cloud-onboarding';
import { cloudConfig } from '../domain/cloud-connection';

const ACCOUNT = '123456789012';
const OWN = 'AKIA' + 'OWNKEY0000000001';
const OLD = 'AKIA' + 'OWNKEY0000000002';
const FOREIGN = 'AKIA' + 'OTHERACCOUNT0003';
const aws = (modules: Record<string, boolean>, name = 'Prod') =>
    ({
        id: 'c_' + name.toLowerCase().padEnd(32, 'a'),
        name,
        provider: 'aws',
        region: 'us-east-1',
        roleArn: 'arn:aws:iam::' + ACCOUNT + ':role/kodus-x',
        buckets: [],
        modules: { posture: true, ...modules },
        issueAssertion: async () => 'jwt',
    }) as never;
const named = (name: string) => Object.assign(new Error(name), { name });
type Command = {
    constructor: { name: string };
    input: Record<string, unknown>;
};

/** Every request each client sent, by command, with its input. */
function mockAws(iam: Record<string, (input: never) => unknown>) {
    const sent: { command: string; input: Record<string, unknown> }[] = [];
    jest.spyOn(STSClient.prototype, 'send').mockImplementation((async (
        command: Command,
    ) => {
        const name = command.constructor.name.replace(/Command$/, '');
        sent.push({ command: 'STS.' + name, input: command.input });
        if (name === 'GetAccessKeyInfo')
            return {
                Account:
                    command.input.AccessKeyId === FOREIGN
                        ? '999999999999'
                        : ACCOUNT,
            };
        return {
            Credentials: {
                AccessKeyId: 'ASIA' + 'SESSION000000000',
                SecretAccessKey: 's',
                SessionToken: 't',
            },
        };
    }) as never);
    jest.spyOn(IAMClient.prototype, 'send').mockImplementation((async (
        command: Command,
    ) => {
        const name = command.constructor.name.replace(/Command$/, '');
        sent.push({ command: 'IAM.' + name, input: command.input });
        const handler = iam[name];
        if (!handler) throw named('AccessDenied');
        return handler(command.input as never);
    }) as never);
    return sent;
}
afterEach(() => jest.restoreAllMocks());

describe('the Keys grant', () => {
    it('is in the template only when the module is on, scoped to the account users, read-only', () => {
        const off = awsPolicies(
            cloudConfig.parse({
                provider: 'aws',
                name: 'Prod',
                region: 'us-east-1',
                roleArn: 'arn:aws:iam::' + ACCOUNT + ':role/kodus-x',
                buckets: [],
            }) as never,
        );
        expect(off.map((p) => p.PolicyName)).not.toContain('Keys');

        const on = awsPolicies(
            cloudConfig.parse({
                provider: 'aws',
                name: 'Prod',
                region: 'us-east-1',
                roleArn: 'arn:aws:iam::' + ACCOUNT + ':role/kodus-x',
                buckets: [],
                modules: { keys: true },
            }) as never,
        );
        const keys = on.find((p) => p.PolicyName === 'Keys');
        expect(keys?.PolicyDocument.Statement).toEqual([
            {
                Effect: 'Allow',
                Action: ['iam:GetAccessKeyLastUsed', 'iam:ListAccessKeys'],
                Resource: 'arn:aws:iam::' + ACCOUNT + ':user/*',
            },
            {
                Effect: 'Allow',
                Action: ['sts:GetAccessKeyInfo'],
                Resource: '*',
            },
        ]);
        // The data deny still applies beside it.
        expect(on.map((p) => p.PolicyName)).toContain('NoData');
    });

    it('a saved connection without the module parses with it off', () => {
        const parsed = cloudConfig.parse({
            provider: 'aws',
            name: 'Prod',
            region: 'us-east-1',
            roleArn: 'arn:aws:iam::' + ACCOUNT + ':role/kodus-x',
            buckets: [],
            modules: { posture: true, threats: true },
        });
        expect(parsed.modules).toEqual({
            posture: true,
            threats: true,
            keys: false,
            governance: false,
            instances: false,
            activity: false,
            network: false,
            access: false,
        });
    });

    it('is proven by IAM answering NoSuchEntity for a user nobody has, and refused on AccessDenied', async () => {
        mockAws({
            ListAccessKeys: () => {
                throw named('NoSuchEntityException');
            },
        });
        const signal = new AbortController().signal;
        await expect(
            keysGranted({ accessKeyId: 'a', secretAccessKey: 's' }, signal),
        ).resolves.toBe(true);
        jest.restoreAllMocks();
        mockAws({});
        await expect(
            keysGranted({ accessKeyId: 'a', secretAccessKey: 's' }, signal),
        ).resolves.toBe(false);
    });
});

describe('checkKeys', () => {
    const iam = {
        GetAccessKeyLastUsed: ({ AccessKeyId }: { AccessKeyId: string }) => {
            if (AccessKeyId === OLD) throw named('NoSuchEntityException');
            return {
                UserName: 'deploy-bot',
                AccessKeyLastUsed: {
                    LastUsedDate: new Date('2026-12-16T10:00:00Z'),
                    ServiceName: 's3',
                },
            };
        },
        ListAccessKeys: () => ({
            AccessKeyMetadata: [
                { AccessKeyId: OWN, Status: 'Active', UserName: 'deploy-bot' },
            ],
        }),
    };

    it('says whose key it is, its state and last use, or that another account owns it', async () => {
        mockAws(iam);
        const checked = await checkKeys(
            [aws({ keys: true })],
            [OWN, OLD, FOREIGN],
        );
        expect(checked.get(OWN)).toEqual({
            connectionId: expect.any(String),
            environment: 'Prod',
            state: 'active',
            owner: 'deploy-bot',
            lastUsed: '2026-12-16',
            service: 's3',
        });
        expect(checked.get(OLD)?.state).toBe('gone');
        expect(checked.get(FOREIGN)).toEqual({
            connectionId: expect.any(String),
            environment: 'Prod',
            state: 'elsewhere',
        });
    });

    it('a key its user no longer lists as active is inactive', async () => {
        mockAws({
            ...iam,
            ListAccessKeys: () => ({
                AccessKeyMetadata: [{ AccessKeyId: OWN, Status: 'Inactive' }],
            }),
        });
        const checked = await checkKeys([aws({ keys: true })], [OWN]);
        expect(checked.get(OWN)?.state).toBe('inactive');
    });

    it('a role without the grant answers unknown, never clean', async () => {
        mockAws({});
        const checked = await checkKeys([aws({ keys: true })], [OWN]);
        expect(checked.get(OWN)).toMatchObject({ state: 'unknown' });
    });

    it('asks nothing of a connection without the module', async () => {
        const sent = mockAws(iam);
        const checked = await checkKeys(
            [aws({ threats: true }), aws({}, 'Dev')],
            [OWN],
        );
        expect(checked.size).toBe(0);
        expect(sent).toEqual([]);
    });

    it('sends only long-term key IDs: never a temporary key, a secret or another kind of value', async () => {
        const sent = mockAws(iam);
        await checkKeys(
            [aws({ keys: true })],
            [
                OWN,
                'ASIA' + 'TEMPORARY0000000',
                'wJalrXUtnFEMI/K7MDENG/bPxRfiCYzz00000000',
                'ghp_' + 'a'.repeat(36),
                OWN + 'TAIL',
            ],
        );
        const asked = sent.flatMap((s) =>
            'AccessKeyId' in s.input ? [s.input.AccessKeyId] : [],
        );
        expect(new Set(asked)).toEqual(new Set([OWN]));
        // Nothing else of the request carries a value from the repository.
        for (const s of sent)
            expect(JSON.stringify(s.input)).not.toMatch(
                /wJalrXUtnFEMI|ghp_|ASIATEMPORARY/,
            );
    });

    it('the owning account answers for a key another connection does not own', async () => {
        mockAws(iam);
        const foreignFirst = {
            ...(aws({ keys: true }, 'Other') as object),
            roleArn: 'arn:aws:iam::999999999999:role/kodus-y',
        } as never;
        const checked = await checkKeys(
            [foreignFirst, aws({ keys: true })],
            [OWN],
        );
        expect(checked.get(OWN)).toMatchObject({
            state: 'active',
            environment: 'Prod',
        });
    });
});
