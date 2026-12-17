import { createZipArchive } from '@libs/common/utils/zip-archive';

export function googleStorageTemplate(
    project: string,
    pool: string,
    issuer: string,
    id: string,
    principal: string,
    buckets: string[],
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
            },
            // No bucket listed: the project's buckets (reads check the project number).
            ...(buckets.length
                ? {
                      google_storage_bucket_iam_member: {
                          kodus: {
                              for_each: ref(
                                  'toset(' + JSON.stringify(buckets) + ')',
                              ),
                              bucket: ref('each.value'),
                              role: ref(roleResource + '.id'),
                              member: principal,
                              depends_on: [
                                  'google_iam_workload_identity_pool_provider.kodus',
                              ],
                          },
                      },
                  }
                : {
                      google_project_iam_member: {
                          kodus: {
                              project,
                              role: ref(roleResource + '.id'),
                              member: principal,
                              depends_on: [
                                  'google_iam_workload_identity_pool_provider.kodus',
                              ],
                          },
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
