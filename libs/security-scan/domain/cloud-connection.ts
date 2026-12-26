import { z } from 'zod';

const uuid = z.string().uuid();
/**
 * Where the account's infrastructure is declared. Terraform: the team's
 * repositories (and an optional folder) a scan maps findings to; none: findings
 * come without a code location.
 */
export const iacSource = z
    .discriminatedUnion('kind', [
        z.object({ kind: z.literal('none') }).strict(),
        z
            .object({
                kind: z.literal('terraform'),
                repositories: z
                    .object({
                        id: z.string().regex(/^[\w.:-]{1,100}$/),
                        path: z
                            .string()
                            .regex(/^(?!.*\.\.)(?!\/)[\w./-]{0,200}$/)
                            .optional(),
                    })
                    .strict()
                    .array()
                    .min(1)
                    .max(5),
            })
            .strict(),
    ])
    .default({ kind: 'none' });
export type IacSource = z.infer<typeof iacSource>;
const common = {
    name: z
        .string()
        .trim()
        .regex(/^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,47}$/),
    iac: iacSource,
};
/**
 * What a connection may read. Posture (storage settings) is always on; AWS can
 * add threats (Security Hub, GuardDuty) and keys (whether an access key the
 * scan found written in a repository is this account's, still active, and
 * when it was last used) and governance (the account's root user, password
 * policy and who holds AdministratorAccess), instances (servers that still
 * accept IMDSv1, in every region) and activity (traces of known attack agents
 * in IAM names and the 90-day event history), network (what the account shows
 * to the internet) and access (who outside can get in, people without a second
 * factor, forgotten keys, and whether anything records it). The template grants exactly the
 * enabled modules. A connection made before a module existed keeps it off.
 */
export const cloudModules = [
    'posture',
    'threats',
    'keys',
    'governance',
    'instances',
    'activity',
    'network',
    'access',
] as const;
export type CloudModule = (typeof cloudModules)[number];
type AwsModules = {
    posture?: true;
    threats?: boolean;
    keys?: boolean;
    governance?: boolean;
    instances?: boolean;
    activity?: boolean;
    network?: boolean;
    access?: boolean;
};
/** Connections stored with the retired cost module parse without it; any other unknown module is refused. */
function withoutCost(value: AwsModules | undefined) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return value;
    const { cost: _retired, ...rest } = value as AwsModules & {
        cost?: unknown;
    };
    return rest;
}
const awsModules = z
    .preprocess(
        withoutCost,
        z
            .object({
                posture: z.literal(true).default(true),
                threats: z.boolean().default(false),
                keys: z.boolean().default(false),
                governance: z.boolean().default(false),
                instances: z.boolean().default(false),
                activity: z.boolean().default(false),
                network: z.boolean().default(false),
                access: z.boolean().default(false),
            })
            .strict(),
    )
    .default({
        posture: true,
        threats: false,
        keys: false,
        governance: false,
        instances: false,
        activity: false,
        network: false,
        access: false,
    });
/** Google Cloud adds governance: the project's IAM policy, service account keys and firewall. */
const gcpModules = z
    .object({
        posture: z.literal(true).default(true),
        governance: z.boolean().default(false),
    })
    .strict()
    .default({ posture: true, governance: false });
const postureOnly = z
    .object({ posture: z.literal(true).default(true) })
    .strict()
    .default({ posture: true });
/** Storage name rules per provider; a declared name that fails them is never read. */
export const storageName = {
    aws: /^(?!.*\.\.)[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/,
    gcp: /^(?!.*\.\.)[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/,
    azure: /^[a-z0-9]{3,24}$/,
} as const;
/** Empty: the scan reads the names the repository declares (an account-wide grant). Listed: only those (a per-resource grant). */
const buckets = z.string().regex(storageName.aws).array().max(20);
export const cloudConfig = z.discriminatedUnion('provider', [
    z
        .object({
            ...common,
            provider: z.literal('aws'),
            modules: awsModules,
            buckets,
            region: z.string().regex(/^[a-z]{2}-[a-z]+-\d$/),
            roleArn: z
                .string()
                .max(512)
                .regex(/^arn:aws:iam::\d{12}:role\/[\w+=,.@/-]+$/),
        })
        .strict(),
    z
        .object({
            ...common,
            provider: z.literal('gcp'),
            modules: gcpModules,
            projectId: z
                .string()
                .regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/)
                .optional(),
            buckets,
            projectNumber: z.string().regex(/^\d{1,20}$/),
            audience: z
                .string()
                .max(512)
                .regex(
                    /^\/\/iam\.googleapis\.com\/projects\/\d+\/locations\/global\/workloadIdentityPools\/[\w-]+\/providers\/[\w-]+$/,
                ),
        })
        .strict(),
    z
        .object({
            ...common,
            provider: z.literal('azure'),
            modules: postureOnly,
            tenantId: uuid,
            clientId: uuid,
            subscriptionId: uuid,
            resourceGroup: z.string().regex(/^[\w-][\w.-]{0,89}$/),
            buckets: z.string().regex(storageName.azure).array().max(20),
        })
        .strict(),
]);
/** Stored connections may predate modules and iac: both are optional here, defaulted on parse. */
export type CloudConfig = z.input<typeof cloudConfig>;
export type CloudConnection = CloudConfig & {
    id: string;
    /** Only an operator's AWS profile (DEEP_SCAN_AWS_PROFILES) assumes its role with an external ID. */
    externalId?: string;
    /** A connection made in Plugins: a short assertion signed in OpenBao. */
    issueAssertion?: () => Promise<string>;
    /** The issuer the stack was set up for: display only, never read to sign or discover. */
    stackIssuer?: string;
};
/** Declarations whose names a connection without a list reads. */
export const declaredKinds = {
    aws: ['aws_s3_bucket_versioning', 'aws_s3_bucket'],
    gcp: ['google_storage_bucket'],
    azure: ['azurerm_storage_account'],
} as const;
export const storageKinds = {
    aws: 'aws_s3_bucket_versioning',
    gcp: 'google_storage_bucket',
    azure: 'azurerm_storage_account',
} as const;

/**
 * Findings whose title Kodus wrote (storage posture, account governance):
 * their text may reach an agent. Every other source is provider text.
 */
export const kodusWorded = (source: string) =>
    ['S3', 'IAM', 'EC2', 'CloudTrail', 'AWS', 'Google Cloud'].includes(source);

/** The modules a stored connection reads; connections made before modules existed read storage versioning only. */
export function modulesOf(config: {
    modules?: Partial<Record<CloudModule, boolean>>;
}) {
    return cloudModules.filter((m) => config.modules?.[m] === true);
}
