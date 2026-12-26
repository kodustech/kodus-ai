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

/** Role ids, the same in the template and in the command: either one updates what the other made. */
const roles = (id: string) => ({
    versioning: 'Kodus_' + id,
    governance: 'KodusGovernance_' + id,
});
const versioningPermissions = ['storage.buckets.get'];

/** As one shell word, whatever it holds. */
const quoted = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";

/**
 * What the template creates, as one line to paste in Cloud Shell: no file to
 * upload, no bucket and no deployment service account. Every step looks
 * before it creates, so the same line also updates the access or finishes a
 * run that stopped. It does nothing when the terminal's user cannot see the
 * project, or when the project number given to Kodus is another project's.
 * The provider goes last: Kodus can sign in only once every grant exists.
 */
export function googleDeployCommand(p: {
    project: string;
    projectNumber: string;
    pool: string;
    issuer: string;
    id: string;
    principal: string;
    buckets: string[];
    governance: boolean;
}) {
    const role = roles(p.id);
    const project = '--project=' + quoted(p.project);
    const at = '--location=global ' + project;
    const member = '--member=' + quoted(p.principal);
    const roleName = (name: string) =>
        '--role=' + quoted(`projects/${p.project}/roles/${name}`);
    const custom = (name: string, title: string, permissions: string[]) => {
        const grants = `${project} --permissions=${permissions.join(',')} --quiet`;
        return (
            `if gcloud iam roles describe ${name} ${project} >/dev/null 2>&1; ` +
            `then run gcloud iam roles update ${name} ${grants}; ` +
            `else run gcloud iam roles create ${name} ${grants} --title=${quoted(title)}; fi`
        );
    };
    const onProject = (action: 'add' | 'remove', name: string) =>
        `gcloud projects ${action}-iam-policy-binding ${quoted(p.project)} ${member} ${roleName(name)} --condition=None`;
    const provider =
        `${at} --workload-identity-pool=${p.pool} --issuer-uri=${quoted(p.issuer)}` +
        ` --attribute-mapping=google.subject=assertion.sub` +
        ` --attribute-condition=${quoted(`assertion.sub == '${p.id}'`)}`;
    const steps = [
        // A grant right after its role or pool can be refused for a few seconds: try again, and show only the last error.
        'run() { for i in 1 2 3 4 5; do "$@" >/dev/null 2>&1 && return; sleep 6; done; "$@" >/dev/null; }',
        'export CLOUDSDK_CORE_DISABLE_PROMPTS=1',
        'set -e',
        `number=$(gcloud projects describe ${quoted(p.project)} --format="value(projectNumber)") || { echo "Nothing was created: open the terminal with an account that can manage this project."; exit 1; }`,
        `if [ "$number" != ${quoted(p.projectNumber)} ]; then echo ${quoted(`Nothing was created: ${p.project} is not project number ${p.projectNumber}. Check both in Kodus.`)}; exit 1; fi`,
        `trap '[ $? = 0 ] || echo "Not finished. Fix the error above and paste the same command again."' EXIT`,
        'echo "Giving Kodus read-only access. It takes about a minute."',
        `run gcloud services enable ${googleGovernanceApis.join(' ')} ${project}`,
        `gcloud iam workload-identity-pools describe ${p.pool} ${at} >/dev/null 2>&1 || run gcloud iam workload-identity-pools create ${p.pool} ${at}`,
        custom(
            role.versioning,
            'Kodus storage versioning ' + p.pool,
            versioningPermissions,
        ),
        ...(p.buckets.length
            ? p.buckets.map(
                  (b) =>
                      `run gcloud storage buckets add-iam-policy-binding gs://${b} ${member} ${roleName(role.versioning)}`,
              )
            : [`run ${onProject('add', role.versioning)}`]),
        ...(p.governance
            ? [
                  custom(
                      role.governance,
                      'Kodus account governance ' + p.pool,
                      googleGovernancePermissions,
                  ),
                  `run ${onProject('add', role.governance)}`,
              ]
            : [
                  // Turned off in Kodus: the grant goes too.
                  `if gcloud iam roles describe ${role.governance} ${project} >/dev/null 2>&1; then ${onProject('remove', role.governance)} >/dev/null 2>&1 || true; fi`,
              ]),
        `if gcloud iam workload-identity-pools providers describe kodus ${at} --workload-identity-pool=${p.pool} >/dev/null 2>&1; ` +
            `then run gcloud iam workload-identity-pools providers update-oidc kodus ${provider}; ` +
            `else run gcloud iam workload-identity-pools providers create-oidc kodus ${provider}; fi`,
        'echo "Done. Go back to Kodus."',
    ];
    return '( ' + steps.join('; ') + ' )';
}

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
                    role_id: roles(id).versioning,
                    title: 'Kodus storage versioning ' + pool,
                    permissions: versioningPermissions,
                },
                // Governance reads the whole project's IAM policy, service
                // account keys (metadata, never the key) and firewall rules.
                ...(governance && {
                    governance: {
                        role_id: roles(id).governance,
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
