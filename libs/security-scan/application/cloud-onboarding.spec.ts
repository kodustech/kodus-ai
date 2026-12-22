import * as onboard from './cloud-onboarding';
import { onboarding, terraformFor, awsPolicies } from './cloud-onboarding';
import { guidedConfig } from './cloud-onboarding';
import type { CloudConfig } from '../domain/cloud-connection';

const id = 'c_' + 'a'.repeat(32);
const issuer = 'https://app.example.test/api/proxy/api/cloud-identity/' + id;
const arn = '${aws_iam_openid_connect_provider.kodus.arn}';
const config = (extra: object = {}) =>
    guidedConfig(
        {
            provider: 'aws',
            name: 'demo',
            accountId: '123456789012',
            region: 'us-east-1',
            buckets: [],
            ...extra,
        },
        id,
    ) as Extract<CloudConfig, { provider: 'aws' }>;

/** The JSON between '# kodus:begin <what>' and '# kodus:end <what>'. */
const marked = (terraform: string, what: string) => {
    const begin = '# kodus:begin ' + what + '\n';
    const from = terraform.indexOf(begin);
    expect(from).toBeGreaterThanOrEqual(0);
    const to = terraform.indexOf('# kodus:end ' + what, from);
    return JSON.parse(terraform.slice(from + begin.length, to));
};

const aws = async (p: ReturnType<typeof config>) => {
    const setup = (await onboarding(id, issuer, p)) as any;
    return { template: setup.template, terraform: setup.terraform as string };
};

const allowed = (doc: any) =>
    doc.Statement.filter((s: any) => s.Effect === 'Allow').flatMap((s: any) =>
        [].concat(s.Action),
    );

describe('the Terraform role', () => {
    it.each([
        ['no list', config()],
        [
            'all modules',
            config({
                modules: {
                    posture: true,
                    threats: true,
                    governance: true,
                    keys: true,
                },
            }),
        ],
        ['listed buckets', config({ buckets: ['example', 'other-one'] })],
    ])('matches the CloudFormation template (%s)', async (_n, p) => {
        const { template, terraform } = await aws(p);
        const res = template.Resources;
        expect(marked(terraform, 'provider')).toEqual({
            url: res.Provider.Properties.Url,
            client_id_list: res.Provider.Properties.ClientIdList,
        });
        expect(marked(terraform, 'role')).toEqual({
            name: res.Role.Properties.RoleName,
            permissions_boundary: res.Role.Properties.PermissionsBoundary,
        });
        const trust = marked(terraform, 'trust');
        expect(trust.Statement[0].Principal.Federated).toBe(arn);
        trust.Statement[0].Principal.Federated = { Ref: 'Provider' };
        expect(trust).toEqual(res.Role.Properties.AssumeRolePolicyDocument);
        const policies = res.Role.Properties.Policies;
        for (const policy of policies)
            expect(marked(terraform, 'policy ' + policy.PolicyName)).toEqual(
                policy.PolicyDocument,
            );
        expect(terraform.match(/# kodus:begin policy /g)).toHaveLength(
            policies.length,
        );
    });

    it('grants every read action of each module and allows no denied action', async () => {
        const { terraform } = await aws(
            config({ modules: { posture: true, threats: true } }),
        );
        const posture = allowed(marked(terraform, 'policy Posture'));
        for (const a of onboard.awsPostureActions) expect(posture).toContain(a);
        for (const a of onboard.awsPostureListActions)
            expect(posture).toContain(a);
        const threats = allowed(marked(terraform, 'policy Threats'));
        for (const a of onboard.awsThreatActions) expect(threats).toContain(a);
        const everything = [...posture, ...threats];
        for (const denied of onboard.awsDeniedActions)
            expect(everything).not.toContain(denied);
        const noData = marked(terraform, 'policy NoData');
        expect(noData.Statement[0]).toMatchObject({
            Effect: 'Deny',
            Action: onboard.awsDeniedActions,
        });
        expect(terraform).not.toMatch(/thumbprint_list\s*=|AccessKey|secret/i);
    });

    it('follows an added action, because it is built from the same constants', () => {
        const added = 's3:GetBucketTagging';
        const before = terraformFor(id, issuer, config());
        onboard.awsPostureActions.push(added);
        try {
            const after = terraformFor(id, issuer, config());
            expect(before).not.toContain(added);
            expect(after).toContain(added);
            expect(marked(after, 'policy Posture')).toEqual(
                awsPolicies(config())[0].PolicyDocument,
            );
        } finally {
            onboard.awsPostureActions.pop();
        }
    });

    it('trusts the same audience and subject as the template and nothing else', async () => {
        const { terraform } = await aws(config());
        const prefix = issuer.slice('https://'.length);
        expect(marked(terraform, 'trust').Statement[0].Condition).toEqual({
            StringEquals: {
                [prefix + ':aud']: 'sts.amazonaws.com',
                [prefix + ':sub']: id,
            },
        });
        expect(terraform).toMatch(/Terraform AWS provider 5\.81 or newer/);
    });
});

describe('the AWS role ceiling', () => {
    // The reads of AWS ReadOnlyAccess (v193) that cover what the modules use.
    const readOnly = [
        /^s3:Get/,
        /^s3:List/,
        /^securityhub:Get/,
        /^guardduty:Get/,
        /^guardduty:List/,
        /^iam:Get/,
        /^iam:List/,
        /^sts:GetAccessKeyInfo$/,
        /^ec2:Describe/,
        /^cloudtrail:LookupEvents$/,
    ];
    const every = config({
        modules: {
            posture: true,
            threats: true,
            governance: true,
            keys: true,
            instances: true,
            activity: true,
        },
    });

    it('puts the role under ReadOnlyAccess in the template and in Terraform', async () => {
        const { template, terraform } = await aws(every);
        expect(template.Resources.Role.Properties.PermissionsBoundary).toBe(
            'arn:aws:iam::aws:policy/ReadOnlyAccess',
        );
        expect(marked(terraform, 'role').permissions_boundary).toBe(
            'arn:aws:iam::aws:policy/ReadOnlyAccess',
        );
        expect(terraform).toMatch(
            /permissions_boundary = local\.kodus_role\.permissions_boundary/,
        );
    });

    it('grants only actions the ceiling allows, so no module loses a read', async () => {
        const granted = awsPolicies(every).flatMap((p) =>
            allowed(p.PolicyDocument),
        );
        expect(granted.length).toBeGreaterThan(10);
        for (const a of granted)
            expect(readOnly.some((r) => r.test(a)) ? a : 'outside: ' + a).toBe(
                a,
            );
    });
});
