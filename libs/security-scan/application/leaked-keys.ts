import { STSClient, GetAccessKeyInfoCommand } from '@aws-sdk/client-sts';
import {
    IAMClient,
    GetAccessKeyLastUsedCommand,
    ListAccessKeysCommand,
} from '@aws-sdk/client-iam';
import { modulesOf, type CloudConnection } from '../domain/cloud-connection';
import type { KeyCheck, KeyState } from '../domain/application-report';
import { awsCredentials, type Aws } from './cloud-read';
import { moduleFailure } from '../domain/cloud-sign-in';

export type { KeyCheck, KeyState };

/** A long-term AWS access key ID: the only part of a key the check ever sends. */
export const ACCESS_KEY_ID = /^AKIA[0-9A-Z]{16}$/;
/** Key IDs checked per scan, across connections. */
export const MAX_KEYS = 20;
// A user name no account has: IAM answers NoSuchEntity when the grant holds,
// AccessDenied when it does not.
const PROBE_USER = 'kodus-deep-scan-probe-no-such-user';

const weight: Record<KeyState, number> = {
    unknown: 0,
    elsewhere: 1,
    gone: 2,
    inactive: 2,
    active: 2,
};

type Credentials = {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
};

/** Whether the role holds the Keys grant: one read call on a user nobody has. */
export async function keysGranted(
    credentials: Credentials,
    signal: AbortSignal,
): Promise<boolean> {
    const state = await keysState(credentials, signal);
    if (state === 'failed') throw new Error('The Keys grant did not answer');
    return state === 'read';
}

/** The Keys grant as the account read reports it: not granted and a failed call are told apart. */
export async function keysState(
    credentials: Credentials,
    signal: AbortSignal,
): Promise<'read' | 'denied' | 'failed'> {
    const iam = new IAMClient({
        region: 'us-east-1',
        credentials,
        maxAttempts: 2,
    });
    try {
        await iam.send(new ListAccessKeysCommand({ UserName: PROBE_USER }), {
            abortSignal: signal,
        });
        return 'read';
    } catch (error) {
        if ((error as Error)?.name === 'NoSuchEntityException') return 'read';
        return moduleFailure(error);
    } finally {
        iam.destroy();
    }
}

/**
 * Asks each AWS connection with the Keys module about the key IDs a scan
 * found, read-only and with the connection's own role: the key itself is
 * never used to sign in, and its secret never leaves the checkout. The first
 * connection that owns a key answers for it; one that cannot read it leaves
 * it to the next.
 */
export async function checkKeys(
    profiles: CloudConnection[],
    keyIds: string[],
    signal?: AbortSignal,
    scanId?: string,
): Promise<Map<string, KeyCheck>> {
    const ids = [...new Set(keyIds.filter((k) => ACCESS_KEY_ID.test(k)))].slice(
        0,
        MAX_KEYS,
    );
    const result = new Map<string, KeyCheck>();
    const connections = profiles.filter(
        (p): p is Aws => p.provider === 'aws' && modulesOf(p).includes('keys'),
    );
    for (const profile of connections) {
        const open = ids.filter((id) => {
            const state = result.get(id)?.state;
            return !state || state === 'elsewhere' || state === 'unknown';
        });
        if (!open.length) break;
        const checked = await checkConnection(
            profile,
            open,
            signal,
            scanId,
        ).catch(() => new Map<string, KeyCheck>());
        // The owning account's answer beats another's "not mine", which
        // beats no answer.
        for (const [id, check] of checked) {
            const before = result.get(id);
            if (!before || weight[check.state] > weight[before.state])
                result.set(id, check);
        }
    }
    return result;
}

async function checkConnection(
    profile: Aws,
    ids: string[],
    signal?: AbortSignal,
    scanId?: string,
): Promise<Map<string, KeyCheck>> {
    const timeout = AbortSignal.timeout(30_000);
    const abortSignal = signal ? AbortSignal.any([timeout, signal]) : timeout;
    const account = profile.roleArn.split(':')[4];
    const base = { connectionId: profile.id, environment: profile.name };
    const checked = new Map<string, KeyCheck>();
    const sts = new STSClient({ region: profile.region, maxAttempts: 2 });
    let iam: IAMClient | undefined;
    try {
        const c = await awsCredentials(profile, sts, abortSignal, scanId);
        const credentials = {
            accessKeyId: c.AccessKeyId,
            secretAccessKey: c.SecretAccessKey,
            sessionToken: c.SessionToken,
        };
        const reader = new STSClient({
            region: profile.region,
            credentials,
            maxAttempts: 2,
        });
        iam = new IAMClient({
            region: 'us-east-1',
            credentials,
            maxAttempts: 2,
        });
        try {
            for (const id of ids) {
                if (abortSignal.aborted) break;
                const owner = await reader
                    .send(new GetAccessKeyInfoCommand({ AccessKeyId: id }), {
                        abortSignal,
                    })
                    .then((r) => r.Account)
                    .catch(() => undefined);
                if (!owner) {
                    checked.set(id, { ...base, state: 'unknown' });
                    continue;
                }
                if (owner !== account) {
                    checked.set(id, { ...base, state: 'elsewhere' });
                    continue;
                }
                checked.set(id, {
                    ...base,
                    ...(await ownKey(iam, id, abortSignal)),
                });
            }
        } finally {
            reader.destroy();
        }
    } finally {
        sts.destroy();
        iam?.destroy();
    }
    return checked;
}

async function ownKey(
    iam: IAMClient,
    id: string,
    abortSignal: AbortSignal,
): Promise<Pick<KeyCheck, 'state' | 'owner' | 'lastUsed' | 'service'>> {
    const used = await iam
        .send(new GetAccessKeyLastUsedCommand({ AccessKeyId: id }), {
            abortSignal,
        })
        .catch((error: Error) =>
            error?.name === 'NoSuchEntityException' ? null : undefined,
        );
    if (used === null) return { state: 'gone' };
    if (!used?.UserName) return { state: 'unknown' };
    const date = used.AccessKeyLastUsed?.LastUsedDate;
    const service = used.AccessKeyLastUsed?.ServiceName;
    const last = {
        owner: used.UserName.slice(0, 64),
        ...(date ? { lastUsed: date.toISOString().slice(0, 10) } : {}),
        ...(service && service !== 'N/A'
            ? { service: service.slice(0, 40) }
            : {}),
    };
    // Last use does not say the state: the user's key list does.
    let marker: string | undefined;
    for (let page = 0; page < 5; page++) {
        const listed = await iam
            .send(
                new ListAccessKeysCommand({
                    UserName: used.UserName,
                    ...(marker ? { Marker: marker } : {}),
                }),
                { abortSignal },
            )
            .catch(() => undefined);
        if (!listed) return { state: 'unknown', ...last };
        const key = listed.AccessKeyMetadata?.find((k) => k.AccessKeyId === id);
        if (key)
            return {
                state: key.Status === 'Active' ? 'active' : 'inactive',
                ...last,
            };
        if (!listed.IsTruncated || !listed.Marker) break;
        marker = listed.Marker;
    }
    return { state: 'gone', ...last };
}
