import {
    STSClient,
    AssumeRoleCommand,
    AssumeRoleWithWebIdentityCommand,
} from '@aws-sdk/client-sts';
import { S3Client, GetBucketVersioningCommand } from '@aws-sdk/client-s3';
import type { CloudConnection } from '../domain/cloud-connection';
import { CloudSignerUnavailableError } from '../infrastructure/cloud-signer';
import { CloudIssuerAddressError } from './cloud-identity';
export async function readStorage(
    profile: CloudConnection,
    signal?: AbortSignal,
    scanId?: string,
) {
    const timeout = AbortSignal.timeout(20000);
    const abortSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
    abortSignal.throwIfAborted();
    const observations = new Map<string, string>(
        profile.buckets.map((b) => [b, 'unknown']),
    );
    if (!profile.buckets.length) return observations;
    if (profile.provider === 'aws') {
        const { region, roleArn, buckets } = profile;

        const sts = new STSClient({ region, maxAttempts: 2 });
        let s3: S3Client | undefined;
        try {
            const c = await awsCredentials(profile, sts, abortSignal, scanId);
            s3 = new S3Client({
                region,
                // A bucket outside the connection's region answers 301 with its own region: retry there.
                followRegionRedirects: true,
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

/**
 * The token Kodus signs itself could not be issued: our side, never an AWS
 * answer. `name` is the original error's name; the message is dropped.
 */
export class SignInStageError extends Error {
    constructor(
        readonly kind: 'kodus-address' | 'kodus-signer' | 'kodus-token',
        name: string,
    ) {
        super(kind);
        this.name = name;
    }
}

async function issueToken(profile: CloudConnection) {
    try {
        return await profile.issueAssertion!();
    } catch (error) {
        const name = String((error as Error)?.name || 'Error');
        throw new SignInStageError(
            error instanceof CloudIssuerAddressError
                ? 'kodus-address'
                : error instanceof CloudSignerUnavailableError
                  ? 'kodus-signer'
                  : 'kodus-token',
            name,
        );
    }
}

/** Google Cloud or Azure answered the sign-in: `name` is what signInCause reads, never their message. */
class FederationError extends Error {
    constructor(name: 'ProviderRefused' | 'NetworkingError') {
        super(name);
        this.name = name;
    }
}

export type Aws = Extract<CloudConnection, { provider: 'aws' }>;

/**
 * The session name AWS records in CloudTrail for a read: the scan id, so the
 * customer can tell which scan read. Allowed characters only, 64 at most.
 */
export function roleSessionName(scanId?: string) {
    const id = (scanId ?? '').replace(/[^\w+=,.@-]/g, '-');
    return ('deep-scan' + (id ? '-' + id : '')).slice(0, 64);
}

export async function awsCredentials(
    profile: Aws,
    sts: STSClient,
    abortSignal: AbortSignal,
    scanId?: string,
) {
    const params = {
        RoleArn: profile.roleArn,
        RoleSessionName: roleSessionName(scanId),
        DurationSeconds: 900,
    };
    // Our token first, so an error from it is never read as AWS's answer.
    const token = profile.issueAssertion ? await issueToken(profile) : '';
    const { Credentials: c } = profile.issueAssertion
        ? await sts.send(
              new AssumeRoleWithWebIdentityCommand({
                  ...params,
                  WebIdentityToken: token,
              }),
              { abortSignal },
          )
        : profile.externalId
          ? await sts.send(
                new AssumeRoleCommand({
                    ...params,
                    ExternalId: profile.externalId,
                }),
                { abortSignal },
            )
          : { Credentials: undefined };
    if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) throw Error();
    return c;
}

/** Whether the provider accepts this connection's identity: the deployment exists and trusts Kodus. */
export async function authenticate(profile: CloudConnection, label?: string) {
    return (await authenticateWith(profile, label)).ok;
}

/** The same check, with the error that refused it, so Test connection can name the cause. */
export async function authenticateWith(
    profile: CloudConnection,
    label?: string,
): Promise<{ ok: true } | { ok: false; error: unknown }> {
    const abortSignal = AbortSignal.timeout(20000);
    try {
        if (profile.provider === 'aws') {
            const sts = new STSClient({
                region: profile.region,
                maxAttempts: 2,
            });
            try {
                await awsCredentials(profile, sts, abortSignal, label);
            } finally {
                sts.destroy();
            }
        } else await federate(profile, abortSignal);
        return { ok: true };
    } catch (error) {
        return { ok: false, error };
    }
}

type Federated = Exclude<CloudConnection, { provider: 'aws' }>;
/** Storage reads ask for storage only; governance needs cloud-platform (the IAM API takes no narrower scope), and the role still grants reads only. */
export async function federate(
    p: Federated,
    signal: AbortSignal,
    scope = 'https://www.googleapis.com/auth/devstorage.read_only',
) {
    // Each connection signs its own short assertion in OpenBao. Never accept tokens from clients.
    if (!/^c_[0-9a-f]{32}$/.test(p.id) || !p.issueAssertion) throw Error();
    const assertion = await issueToken(p);
    signal.throwIfAborted();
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
                      scope,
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
    ).catch((error) => {
        // The time limit keeps its own name; no answer at all is the network.
        throw signal.aborted ? error : new FederationError('NetworkingError');
    });
    if (!response.ok)
        throw new FederationError(
            response.status >= 500 || response.status === 429
                ? 'NetworkingError'
                : 'ProviderRefused',
        );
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
