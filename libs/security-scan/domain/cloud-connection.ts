import { z } from 'zod';

const uuid = z.string().uuid();
const common = {
    name: z
        .string()
        .trim()
        .regex(/^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,47}$/),
};
const buckets = z
    .string()
    .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/)
    .refine((v) => !v.includes('..'))
    .array()
    .min(1)
    .max(20);
export const cloudConfig = z.discriminatedUnion('provider', [
    z
        .object({
            ...common,
            provider: z.literal('aws'),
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
            tenantId: uuid,
            clientId: uuid,
            subscriptionId: uuid,
            resourceGroup: z.string().regex(/^[\w-][\w.-]{0,89}$/),
            buckets: z
                .string()
                .regex(/^[a-z0-9]{3,24}$/)
                .array()
                .min(1)
                .max(20),
        })
        .strict(),
]);
export type CloudConfig = z.infer<typeof cloudConfig>;
export type CloudConnection = CloudConfig & {
    id: string;
    externalId: string;
    issueAssertion?: () => string;
};
export const storageKinds = {
    aws: 'aws_s3_bucket_versioning',
    gcp: 'google_storage_bucket',
    azure: 'azurerm_storage_account',
} as const;
