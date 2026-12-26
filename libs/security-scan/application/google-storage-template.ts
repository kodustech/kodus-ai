import { createZipArchive } from '@libs/common/utils/zip-archive';

/** Read-only: list and get, nothing that creates a key or changes a rule. */
export const googleGovernancePermissions = [
    'resourcemanager.projects.getIamPolicy',
    'iam.serviceAccounts.list',
    'iam.serviceAccountKeys.list',
    'compute.firewalls.list',
];

/**
 * The APIs those reads go through. A new project has them off, and a read then
 * fails though the role is granted. Compute Engine is not turned on: without
 * it the project has no firewall to read.
 */
export const googleGovernanceApis = [
    'cloudresourcemanager.googleapis.com',
    'iam.googleapis.com',
];

export function googleStorageTemplate(
    project: string,
    pool: string,
    issuer: string,
    id: string,
    principal: string,
    buckets: string[],
    governance = false,
) {
    const ref = (key: string) => '$' + '{' + key + '}';
    const poolResource = 'google_iam_workload_identity_pool.kodus';
    const roleResource = 'google_project_iam_custom_role.versioning';
    return {
        terraform: {
            required_providers: {
                google: {
                    source: 'hashicorp/google',
                    version: '>= 6.0, < 8.0',
                },
            },
        },
        provider: { google: { project } },
        resource: {
            ...(governance && {
                google_project_service: {
                    governance: {
                        for_each: ref(
                            'toset(' +
                                JSON.stringify(googleGovernanceApis) +
                                ')',
                        ),
                        project,
                        service: ref('each.value'),
                        // Removing Kodus never turns off an API the project uses.
                        disable_on_destroy: false,
                    },
                },
            }),
            google_iam_workload_identity_pool: {
                kodus: { workload_identity_pool_id: pool },
            },
            google_iam_workload_identity_pool_provider: {
                kodus: {
                    workload_identity_pool_id: ref(
                        poolResource + '.workload_identity_pool_id',
                    ),
                    workload_identity_pool_provider_id: 'kodus',
                    attribute_mapping: { 'google.subject': 'assertion.sub' },
                    attribute_condition: "assertion.sub == '" + id + "'",
                    oidc: [{ issuer_uri: issuer }],
                },
            },
            google_project_iam_custom_role: {
                versioning: {
                    role_id: 'Kodus_' + id,
                    title: 'Kodus storage versioning ' + pool,
                    permissions: ['storage.buckets.get'],
                },
                // Governance reads the whole project's IAM policy, service
                // account keys (metadata, never the key) and firewall rules.
                ...(governance && {
                    governance: {
                        role_id: 'KodusGovernance_' + id,
                        title: 'Kodus account governance ' + pool,
                        permissions: googleGovernancePermissions,
                    },
                }),
            },
            // No bucket listed: the project's buckets (reads check the project number).
            ...(buckets.length > 0 && {
                google_storage_bucket_iam_member: {
                    kodus: {
                        for_each: ref('toset(' + JSON.stringify(buckets) + ')'),
                        bucket: ref('each.value'),
                        role: ref(roleResource + '.id'),
                        member: principal,
                        depends_on: [
                            'google_iam_workload_identity_pool_provider.kodus',
                        ],
                    },
                },
            }),
            ...((!buckets.length || governance) && {
                google_project_iam_member: {
                    ...(!buckets.length && {
                        kodus: {
                            project,
                            role: ref(roleResource + '.id'),
                            member: principal,
                            depends_on: [
                                'google_iam_workload_identity_pool_provider.kodus',
                            ],
                        },
                    }),
                    ...(governance && {
                        governance: {
                            project,
                            role: ref(
                                'google_project_iam_custom_role.governance.id',
                            ),
                            member: principal,
                            depends_on: [
                                'google_iam_workload_identity_pool_provider.kodus',
                            ],
                        },
                    }),
                },
            }),
        },
    };
}

export async function googleZip(template: object) {
    const archive = createZipArchive();
    const chunks: Buffer[] = [];
    const done = new Promise<void>((resolve, reject) => {
        archive.on('data', (chunk: Buffer) => chunks.push(chunk));
        archive.once('error', reject);
        archive.once('end', resolve);
    });
    archive.append(JSON.stringify(template, null, 2), { name: 'main.tf.json' });
    await Promise.all([archive.finalize(), done]);
    return Buffer.concat(chunks).toString('base64');
}
