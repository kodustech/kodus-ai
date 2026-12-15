import {
    STSClient,
    AssumeRoleCommand,
    AssumeRoleWithWebIdentityCommand,
} from '@aws-sdk/client-sts';
import { S3Client, GetBucketVersioningCommand } from '@aws-sdk/client-s3';
import { readFile } from 'node:fs/promises';
import type { CloudConnection } from '../domain/cloud-connection';
export async function readStorage(
    profile: CloudConnection,
    signal?: AbortSignal,
) {
    const timeout = AbortSignal.timeout(20000);
    const abortSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
    abortSignal.throwIfAborted();
    const observations = new Map<string, string>(
        profile.buckets.map((b) => [b, 'unknown']),
    );
    if (profile.provider === 'aws') {
        const { region, roleArn, externalId, buckets } = profile;

        const sts = new STSClient({ region, maxAttempts: 2 });
        let s3: S3Client | undefined;
        try {
            const params = {
                RoleArn: roleArn,
                RoleSessionName: 'deep-scan',
                DurationSeconds: 900,
            };
            const { Credentials: c } = profile.issueAssertion
                ? await sts.send(
                      new AssumeRoleWithWebIdentityCommand({
                          ...params,
                          WebIdentityToken: profile.issueAssertion(),
                      }),
                      { abortSignal },
                  )
                : await sts.send(
                      new AssumeRoleCommand({
                          ...params,
                          ExternalId: externalId,
                      }),
                      { abortSignal },
                  );
            if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken)
                throw Error();
            s3 = new S3Client({
                region,
                maxAttempts: 2,
                credentials: {
                    accessKeyId: c.AccessKeyId,
                    secretAccessKey: c.SecretAccessKey,
                    sessionToken: c.SessionToken,
                },
            });
            for (const Bucket of buckets) {
                if (abortSignal.aborted) break;
                const result = await s3
                    .send(
                        new GetBucketVersioningCommand({
                            Bucket,
                            ExpectedBucketOwner: roleArn.split(':')[4],
                        }),
                        { abortSignal },
                    )
                    .catch(() => undefined);
                if (result)
                    observations.set(Bucket, result.Status ?? 'Disabled');
            }
        } catch {
            /* Unread resources remain unknown. */
        } finally {
            sts.destroy();
            s3?.destroy();
        }
    } else {
        try {
            const access = await federate(profile, abortSignal);
            for (const name of observations.keys()) {
                if (abortSignal.aborted) break;
                const state = await readVersion(
                    profile,
                    name,
                    access,
                    abortSignal,
                ).catch(() => undefined);
                if (typeof state === 'boolean')
                    observations.set(name, state ? 'Enabled' : 'Disabled');
            }
        } catch {
            /* Retain unknown on identity or provider failure. */
        }
    }
    signal?.throwIfAborted();
    return observations;
}

type Federated = Exclude<CloudConnection, { provider: 'aws' }>;
async function federate(p: Federated, signal: AbortSignal) {
    // Each connection has a dedicated rotating assertion. Never accept paths or tokens from clients.
    if (!/^c_[0-9a-f]{32}$/.test(p.id)) throw Error();
    const assertion =
        p.issueAssertion?.() ??
        (
            await readFile('/var/run/kodus/cloud/' + p.id + '.jwt', {
                encoding: 'utf8',
                signal,
            })
        ).trim();
    if (!assertion) throw Error();
    const google = p.provider === 'gcp';
    const response = await fetch(
        google
            ? 'https://sts.googleapis.com/v1/token'
            : 'https://login.microsoftonline.com/' +
                  p.tenantId +
                  '/oauth2/v2.0/token',
        {
            method: 'POST',
            redirect: 'error',
            signal,
            headers: {
                'Content-Type': google
                    ? 'application/json'
                    : 'application/x-www-form-urlencoded',
            },
            body: google
                ? JSON.stringify({
                      grantType:
                          'urn:ietf:params:oauth:grant-type:token-exchange',
                      audience: p.audience,
                      scope: 'https://www.googleapis.com/auth/devstorage.read_only',
                      requestedTokenType:
                          'urn:ietf:params:oauth:token-type:access_token',
                      subjectTokenType: 'urn:ietf:params:oauth:token-type:jwt',
                      subjectToken: assertion,
                  })
                : new URLSearchParams({
                      client_id: p.clientId,
                      scope: 'https://management.azure.com/.default',
                      grant_type: 'client_credentials',
                      client_assertion_type:
                          'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
                      client_assertion: assertion,
                  }),
        },
    );
    if (!response.ok) throw Error();
    const { access_token } = (await response.json()) as {
        access_token?: string;
    };
    if (typeof access_token !== 'string' || !access_token) throw Error();
    return access_token;
}

async function readVersion(
    p: Federated,
    name: string,
    token: string,
    signal: AbortSignal,
) {
    const url =
        p.provider === 'gcp'
            ? 'https://storage.googleapis.com/storage/v1/b/' +
              name +
              '?fields=projectNumber,versioning'
            : 'https://management.azure.com/subscriptions/' +
              p.subscriptionId +
              '/resourceGroups/' +
              p.resourceGroup +
              '/providers/Microsoft.Storage/storageAccounts/' +
              name +
              '/blobServices/default?api-version=2024-01-01';
    const response = await fetch(url, {
        signal,
        redirect: 'error',
        headers: { Authorization: 'Bearer ' + token },
    });
    if (!response.ok) return;
    const data = (await response.json()) as {
        projectNumber?: string;
        versioning?: { enabled?: boolean };
        properties?: { isVersioningEnabled?: boolean };
    };
    if (p.provider === 'gcp') {
        if (data.projectNumber !== p.projectNumber) return;
        return data.versioning === undefined ? false : data.versioning?.enabled;
    }
    return data.properties?.isVersioningEnabled;
}
