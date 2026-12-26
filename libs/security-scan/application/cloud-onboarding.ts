import {
    googleDeployCommand,
    googleStorageTemplate,
    googleZip,
} from './google-storage-template';
import { z } from 'zod';
import {
    cloudConfig,
    modulesOf,
    type CloudConfig,
} from '../domain/cloud-connection';
import { audience } from './cloud-identity';

export function guidedConfig(input: unknown, id: string) {
    const { provider, ...values } = z
        .object({ provider: z.enum(['aws', 'azure', 'gcp']) })
        .passthrough()
        .parse(input);
    const name = 'kodus-' + id.slice(2, 22);
    if (provider === 'aws') {
        const { accountId, ...rest } = values;
        const account = z
            .string()
            .regex(/^\d{12}$/)
            .parse(accountId);
        return cloudConfig.parse({
            ...rest,
            provider,
            roleArn: 'arn:aws:iam::' + account + ':role/' + name,
        });
    }
    if (provider === 'gcp') {
        z.string()
            .regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/)
            .parse(values.projectId);
        const project = z
            .string()
            .regex(/^\d{1,20}$/)
            .parse(values.projectNumber);
        return cloudConfig.parse({
            ...values,
            provider,
            audience:
                '//iam.googleapis.com/projects/' +
                project +
                '/locations/global/workloadIdentityPools/' +
                name +
                '/providers/kodus',
        });
    }
    // The portal returns a managed identity client ID only after deployment.
    return cloudConfig.parse({
        ...values,
        provider,
        clientId: '00000000-0000-0000-0000-000000000000',
    });
}

/**
 * The ceiling of the Kodus role: whatever its own policies say, it can never
 * do more than read. It also lets a team whose deploy role may only create
 * roles under a boundary deploy the stack as it comes. Every action the
 * modules grant is a read this policy allows (checked against version v193).
 */
export const AWS_PERMISSIONS_BOUNDARY =
    'arn:aws:iam::aws:policy/ReadOnlyAccess';

export async function onboarding(id: string, issuer: string, p: CloudConfig) {
    const aud = audience(p);
    const name = 'kodus-' + id.slice(2, 22);
    if (p.provider === 'aws') {
        const prefix = issuer.slice('https://'.length);
        return {
            id,
            modules: modulesOf(p),
            provider: p.provider,
            region: p.region,
            account: p.roleArn.split(':')[4],
            consoleUrl:
                'https://' +
                p.region +
                '.console.aws.amazon.com/cloudformation/home?region=' +
                p.region +
                '#/stacks/create/template',
            terraform: terraformFor(id, issuer, p),
            template: {
                AWSTemplateFormatVersion: '2010-09-09',
                Description:
                    'Kodus Deep Scan read-only access: ' +
                    modulesOf(p).join(', '),
                Resources: {
                    Provider: {
                        Type: 'AWS::IAM::OIDCProvider',
                        Properties: { Url: issuer, ClientIdList: [aud] },
                    },
                    Role: {
                        Type: 'AWS::IAM::Role',
                        Properties: {
                            RoleName: name,
                            PermissionsBoundary: AWS_PERMISSIONS_BOUNDARY,
                            AssumeRolePolicyDocument: {
                                Version: '2012-10-17',
                                Statement: [
                                    {
                                        Effect: 'Allow',
                                        Principal: {
                                            Federated: { Ref: 'Provider' },
                                        },
                                        Action: 'sts:AssumeRoleWithWebIdentity',
                                        Condition: {
                                            StringEquals: {
                                                [prefix + ':aud']: aud,
                                                [prefix + ':sub']: id,
                                            },
                                        },
                                    },
                                ],
                            },
                            Policies: awsPolicies(p),
                        },
                    },
                },
            },
        };
    }
    if (p.provider === 'gcp') {
        const principal =
            'principal://iam.googleapis.com/' +
            p.audience
                .slice('//iam.googleapis.com/'.length)
                .split('/providers/')[0] +
            '/subject/' +
            id;
        const template = googleStorageTemplate(
            p.projectId,
            name,
            issuer,
            id,
            principal,
            p.buckets,
            modulesOf(p).includes('governance'),
        );
        return {
            id,
            modules: modulesOf(p),
            provider: p.provider,
            issuer,
            pool: name,
            project: p.projectId,
            principal,
            // A connection from before the project id was asked for has only its number.
            ...(p.projectId && {
                command: googleDeployCommand({
                    project: p.projectId,
                    projectNumber: p.projectNumber,
                    pool: name,
                    issuer,
                    id,
                    principal,
                    buckets: p.buckets,
                    governance: modulesOf(p).includes('governance'),
                }),
            }),
            zip: await googleZip(template),
            consoleUrl:
                'https://console.cloud.google.com/infra-manager/deployments?project=' +
                p.projectId,
        };
    }
    const identityType = 'Microsoft.ManagedIdentity/userAssignedIdentities';
    const identity = "resourceId('" + identityType + "', '" + name + "')";
    const principal = 'reference(' + identity + ", '2023-01-31').principalId";
    const roleName = "[guid(resourceGroup().id,'" + name + "')]";
    const roleId =
        "[resourceId('Microsoft.Authorization/roleDefinitions', " +
        roleName.slice(1, -1) +
        ')]';
    return {
        id,
        modules: modulesOf(p),
        provider: p.provider,
        consoleUrl: 'https://portal.azure.com/#create/Microsoft.Template',
        resourceGroup: p.resourceGroup,
        subscription: p.subscriptionId,
        template: {
            $schema:
                'https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#',
            contentVersion: '1.0.0.0',
            resources: [
                {
                    type: identityType,
                    apiVersion: '2023-01-31',
                    name,
                    location: '[resourceGroup().location]',
                },
                {
                    type: identityType + '/federatedIdentityCredentials',
                    apiVersion: '2023-01-31',
                    name: `[concat('${name}', '/kodus')]`,
                    dependsOn: ['[' + identity + ']'],
                    properties: { issuer, subject: id, audiences: [aud] },
                },
                {
                    type: 'Microsoft.Authorization/roleDefinitions',
                    apiVersion: '2022-04-01',
                    name: roleName,
                    properties: {
                        roleName: name,
                        type: 'CustomRole',
                        permissions: [
                            {
                                actions: [
                                    'Microsoft.Storage/storageAccounts/blobServices/read',
                                ],
                            },
                        ],
                        assignableScopes: ['[resourceGroup().id]'],
                    },
                },
                ...(p.buckets.length ? p.buckets : ['']).map((b) => ({
                    type: 'Microsoft.Authorization/roleAssignments',
                    apiVersion: '2022-04-01',
                    name:
                        "[guid(resourceGroup().id,'" + name + "','" + b + "')]",
                    // No account listed: the resource group the deployment targets.
                    ...(b
                        ? { scope: 'Microsoft.Storage/storageAccounts/' + b }
                        : {}),
                    dependsOn: ['[' + identity + ']', roleId],
                    properties: {
                        principalType: 'ServicePrincipal',
                        principalId: '[' + principal + ']',
                        roleDefinitionId: roleId,
                    },
                })),
            ],
            outputs: {
                clientId: {
                    type: 'string',
                    value:
                        '[reference(' + identity + ", '2023-01-31').clientId]",
                },
            },
        },
    };
}

type AwsConfig = Extract<CloudConfig, { provider: 'aws' }>;
const PROVIDER_ARN = '${aws_iam_openid_connect_provider.kodus.arn}';
const json = (value: unknown) => JSON.stringify(value, null, 2);

/**
 * The same AWS access as the CloudFormation template, as Terraform: built
 * from the same name, audience, trust condition and policies, so the two
 * cannot differ. Each JSON document sits between kodus:begin and kodus:end
 * markers so a spec can parse it back. Read-only actions, no account secret.
 */
export function terraformFor(id: string, issuer: string, p: AwsConfig) {
    const aud = audience(p);
    const name = 'kodus-' + id.slice(2, 22);
    const prefix = issuer.slice('https://'.length);
    const trust = {
        Version: '2012-10-17',
        Statement: [
            {
                Effect: 'Allow',
                Principal: { Federated: PROVIDER_ARN },
                Action: 'sts:AssumeRoleWithWebIdentity',
                Condition: {
                    StringEquals: {
                        [prefix + ':aud']: aud,
                        [prefix + ':sub']: id,
                    },
                },
            },
        ],
    };
    const label = (policy: string) => 'kodus_' + policy.toLowerCase();
    return [
        '# Kodus Deep Scan read-only access: ' + modulesOf(p).join(', '),
        '# Use this instead of the CloudFormation stack, not with it.',
        '# Needs the Terraform AWS provider 5.81 or newer (thumbprint_list is optional there).',
        '',
        'locals {',
        '  kodus_provider = (',
        '# kodus:begin provider',
        json({ url: issuer, client_id_list: [aud] }),
        '# kodus:end provider',
        '  )',
        '  kodus_role = (',
        '# kodus:begin role',
        json({ name, permissions_boundary: AWS_PERMISSIONS_BOUNDARY }),
        '# kodus:end role',
        '  )',
        '}',
        '',
        'resource "aws_iam_openid_connect_provider" "kodus" {',
        '  url            = local.kodus_provider.url',
        '  client_id_list = local.kodus_provider.client_id_list',
        '}',
        '',
        'resource "aws_iam_role" "kodus" {',
        '  name = local.kodus_role.name',
        '  permissions_boundary = local.kodus_role.permissions_boundary',
        '  assume_role_policy = jsonencode(',
        '# kodus:begin trust',
        json(trust),
        '# kodus:end trust',
        '  )',
        '}',
        ...awsPolicies(p).flatMap((policy) => [
            '',
            'resource "aws_iam_role_policy" "' +
                label(policy.PolicyName) +
                '" {',
            '  name = ' + JSON.stringify(policy.PolicyName),
            '  role = aws_iam_role.kodus.id',
            '  policy = jsonencode(',
            '# kodus:begin policy ' + policy.PolicyName,
            json(policy.PolicyDocument),
            '# kodus:end policy ' + policy.PolicyName,
            '  )',
            '}',
        ]),
        '',
    ].join('\n');
}

/** Storage settings a posture read needs: configuration only, never objects. */
export const awsPostureActions = [
    's3:GetBucketVersioning',
    's3:GetBucketPublicAccessBlock',
    's3:GetBucketPolicyStatus',
    's3:GetEncryptionConfiguration',
    's3:GetBucketLogging',
];
/** Added when no bucket list is given: the account's buckets and its block setting. */
export const awsPostureListActions = [
    's3:ListAllMyBuckets',
    's3:GetAccountPublicAccessBlock',
];
/** The threats module: findings of the account's security services. */
export const awsThreatActions = [
    'securityhub:GetFindings',
    'guardduty:ListDetectors',
    'guardduty:ListFindings',
    'guardduty:GetFindings',
];
/** The instances module: which servers still accept IMDSv1, in every region. */
export const awsInstanceActions = [
    'ec2:DescribeRegions',
    'ec2:DescribeInstances',
];
/** The activity module: IAM names and the 90-day event history. */
export const awsActivityActions = [
    'iam:ListUsers',
    'iam:ListRoles',
    'cloudtrail:LookupEvents',
];
/** The network module: public addresses, open rules, disks and images shared with everyone. */
export const awsNetworkActions = [
    'ec2:DescribeRegions',
    'ec2:DescribeNetworkInterfaces',
    'ec2:DescribeSecurityGroups',
    'ec2:DescribeSnapshots',
    'ec2:DescribeImages',
];
/** The access module: role trust, people's second factor and keys, and the account's alarms. */
export const awsAccessActions = [
    'iam:ListRoles',
    'iam:ListUsers',
    'iam:GetLoginProfile',
    'iam:ListMFADevices',
    'iam:ListAccessKeys',
    'iam:GetAccessKeyLastUsed',
    'cloudtrail:DescribeTrails',
    'cloudtrail:GetTrailStatus',
    'guardduty:ListDetectors',
    'guardduty:GetDetector',
];
/** Never granted, and denied outright so a later broad grant cannot add them. */
export const awsDeniedActions = [
    's3:GetObject*',
    's3:PutObject*',
    's3:DeleteObject*',
    's3:ListBucket',
    's3:ListBucketVersions',
    's3:ListMultipartUploadParts',
    's3:PutBucket*',
    's3:DeleteBucket*',
];
/**
 * One inline policy per enabled module. Listed buckets keep the grant to
 * exactly those resources, with no listing; without a list, posture lists the
 * account's buckets and reads their settings.
 */
export function awsPolicies(p: AwsConfig) {
    const modules = modulesOf(p);
    const doc = (Statement: object[]) => ({
        Version: '2012-10-17',
        Statement,
    });
    const policies = [
        {
            PolicyName: 'Posture',
            PolicyDocument: doc([
                {
                    Effect: 'Allow',
                    Action: awsPostureActions,
                    Resource: p.buckets.length
                        ? p.buckets.map((b) => 'arn:aws:s3:::' + b)
                        : 'arn:aws:s3:::*',
                },
                ...(p.buckets.length
                    ? []
                    : [
                          {
                              Effect: 'Allow',
                              Action: awsPostureListActions,
                              Resource: '*',
                          },
                      ]),
            ]),
        },
        {
            PolicyName: 'NoData',
            PolicyDocument: doc([
                { Effect: 'Deny', Action: awsDeniedActions, Resource: '*' },
            ]),
        },
    ];
    if (modules.includes('threats'))
        policies.push({
            PolicyName: 'Threats',
            PolicyDocument: doc([
                {
                    Effect: 'Allow',
                    Action: awsThreatActions,
                    Resource: '*',
                },
            ]),
        });
    if (modules.includes('governance'))
        policies.push({
            PolicyName: 'Governance',
            PolicyDocument: doc(awsGovernanceStatements),
        });
    if (modules.includes('instances'))
        policies.push({
            PolicyName: 'Instances',
            PolicyDocument: doc([
                { Effect: 'Allow', Action: awsInstanceActions, Resource: '*' },
            ]),
        });
    if (modules.includes('network'))
        policies.push({
            PolicyName: 'Network',
            PolicyDocument: doc([
                { Effect: 'Allow', Action: awsNetworkActions, Resource: '*' },
            ]),
        });
    if (modules.includes('access'))
        policies.push({
            PolicyName: 'Access',
            PolicyDocument: doc([
                { Effect: 'Allow', Action: awsAccessActions, Resource: '*' },
            ]),
        });
    if (modules.includes('activity'))
        policies.push({
            PolicyName: 'Activity',
            PolicyDocument: doc([
                { Effect: 'Allow', Action: awsActivityActions, Resource: '*' },
            ]),
        });
    if (modules.includes('keys'))
        policies.push({
            PolicyName: 'Keys',
            PolicyDocument: doc(awsKeyStatements(p.roleArn.split(':')[4])),
        });
    return policies;
}

/**
 * Governance: the account summary (root MFA, root access keys), the password
 * policy, and who holds the AWS managed AdministratorAccess policy. Read-only
 * metadata: nothing here creates a credential report or changes the account.
 */
export const awsGovernanceStatements = [
    {
        Effect: 'Allow',
        Action: ['iam:GetAccountSummary', 'iam:GetAccountPasswordPolicy'],
        Resource: '*',
    },
    {
        Effect: 'Allow',
        Action: ['iam:ListEntitiesForPolicy'],
        Resource: 'arn:aws:iam::aws:policy/AdministratorAccess',
    },
];

/**
 * Keys: which account owns an access key ID, and, for this account's users,
 * when the key was last used and whether it is active. Metadata only: the
 * secret of a key is never readable after it is created, and nothing here
 * can create, change or delete a key or a user.
 */
export function awsKeyStatements(account: string) {
    return [
        {
            Effect: 'Allow',
            Action: ['iam:GetAccessKeyLastUsed', 'iam:ListAccessKeys'],
            Resource: 'arn:aws:iam::' + account + ':user/*',
        },
        {
            Effect: 'Allow',
            Action: ['sts:GetAccessKeyInfo'],
            Resource: '*',
        },
    ];
}
