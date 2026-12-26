import { STSClient } from '@aws-sdk/client-sts';
import { S3Client, ListBucketsCommand } from '@aws-sdk/client-s3';
import {
    SecurityHubClient,
    GetFindingsCommand,
} from '@aws-sdk/client-securityhub';
import {
    GuardDutyClient,
    ListDetectorsCommand,
} from '@aws-sdk/client-guardduty';
import {
    modulesOf,
    type CloudConnection,
    type CloudModule,
} from '../domain/cloud-connection';
import { notGranted } from '../domain/cloud-sign-in';
import { authenticateWith, awsCredentials, readStorage } from './cloud-read';
import { keysGranted } from './leaked-keys';
import { governanceGranted } from './cloud-governance';
import { instancesGranted } from './cloud-instances';
import { activityGranted } from './cloud-activity';
import { networkGranted } from './cloud-network';
import { accessGranted } from './cloud-access';
import { gcpGovernanceGranted } from './gcp-governance';

export type ModuleState = Partial<Record<CloudModule, boolean>>;

/**
 * Which enabled modules the provider grants, each proven by one read-only call.
 * Posture with listed names needs every name readable; without a list, the
 * account listing (AWS) or the identity (Google Cloud, Azure). A refused call
 * leaves its module off and never blocks the others. One that did not answer
 * (a timeout, a throttled call) is listed in `unanswered`: it proves nothing.
 */
export async function checkModules(
    profile: CloudConnection,
    /** Named in CloudTrail beside the role session: Test connection passes 'test'. */
    label = 'test',
): Promise<{
    modules: ModuleState;
    observed: number;
    signInError?: unknown;
    unanswered?: CloudModule[];
}> {
    const enabled = modulesOf(profile);
    const wanted = enabled.length ? enabled : (['posture'] as CloudModule[]);
    let observed = 0;
    const modules: ModuleState = {};
    const unanswered: CloudModule[] = [];
    const ask = async (m: CloudModule, granted: () => Promise<boolean>) => {
        try {
            modules[m] = await granted();
        } catch {
            modules[m] = false;
            unanswered.push(m);
        }
    };
    if (profile.buckets.length) {
        const values = await readStorage(profile, undefined, label);
        observed = [...values.values()].filter((v) => v !== 'unknown').length;
        modules.posture = observed === profile.buckets.length;
    }
    // Made before modules: its role reads named buckets' versioning only, so the identity is the proof.
    if (!enabled.length && !profile.buckets.length) {
        const proof = await authenticateWith(profile, label);
        modules.posture = proof.ok;
        return {
            modules,
            observed,
            ...('error' in proof && { signInError: proof.error }),
        };
    }
    if (profile.provider !== 'aws') {
        let signInError: unknown;
        if (!profile.buckets.length) {
            const proof = await authenticateWith(profile, label);
            modules.posture = proof.ok;
            if ('error' in proof) signInError = proof.error;
        }
        // A refused sign-in already says why: no module is asked.
        if (profile.provider === 'gcp' && wanted.includes('governance')) {
            if (signInError === undefined)
                await ask('governance', () =>
                    gcpGovernanceGranted(profile, AbortSignal.timeout(20000)),
                );
            else modules.governance = false;
        }
        return {
            modules,
            observed,
            ...(unanswered.length && { unanswered }),
            ...(signInError !== undefined && { signInError }),
        };
    }
    const signal = AbortSignal.timeout(20000);
    const sts = new STSClient({ region: profile.region, maxAttempts: 2 });
    let signInError: unknown;
    try {
        const c = await awsCredentials(profile, sts, signal, label).catch(
            (error) => {
                signInError = error;
                throw error;
            },
        );
        const credentials = {
            accessKeyId: c.AccessKeyId,
            secretAccessKey: c.SecretAccessKey,
            sessionToken: c.SessionToken,
        };
        const probe = async (call: () => Promise<unknown>) =>
            call().then(() => true, notGranted);
        const region = profile.region;
        if (!profile.buckets.length && wanted.includes('posture'))
            await ask('posture', () =>
                probe(() =>
                    use(
                        new S3Client({ region, credentials, maxAttempts: 2 }),
                        (s3) =>
                            s3.send(new ListBucketsCommand({ MaxBuckets: 1 }), {
                                abortSignal: signal,
                            }),
                    ),
                ),
            );
        if (wanted.includes('threats'))
            await ask('threats', async () => {
                // Either source is enough: one that did not answer matters
                // only when the other is refused.
                const hub = await probe(() =>
                    use(
                        new SecurityHubClient({
                            region,
                            credentials,
                            maxAttempts: 2,
                        }),
                        (client) =>
                            client.send(
                                new GetFindingsCommand({ MaxResults: 1 }),
                                { abortSignal: signal },
                            ),
                    ),
                ).catch((error: unknown) => ({ error }));
                if (hub === true) return true;
                const duty = await probe(() =>
                    use(
                        new GuardDutyClient({
                            region,
                            credentials,
                            maxAttempts: 2,
                        }),
                        (client) =>
                            client.send(
                                new ListDetectorsCommand({ MaxResults: 1 }),
                                { abortSignal: signal },
                            ),
                    ),
                );
                if (!duty && hub !== false) throw hub.error;
                return duty;
            });
        const grants: [CloudModule, () => Promise<boolean>][] = [
            ['keys', () => keysGranted(credentials, signal)],
            ['governance', () => governanceGranted(credentials, signal)],
            ['instances', () => instancesGranted(region, credentials, signal)],
            ['activity', () => activityGranted(region, credentials, signal)],
            ['network', () => networkGranted(region, credentials, signal)],
            ['access', () => accessGranted(region, credentials, signal)],
        ];
        for (const [m, granted] of grants)
            if (wanted.includes(m)) await ask(m, granted);
    } catch {
        for (const m of wanted) modules[m] ??= false;
    } finally {
        sts.destroy();
    }
    for (const m of wanted) modules[m] ??= false;
    return {
        modules,
        observed,
        ...(unanswered.length && { unanswered }),
        ...(signInError !== undefined && { signInError }),
    };
}

async function use<C extends { destroy(): void }, T>(
    client: C,
    call: (client: C) => Promise<T>,
) {
    try {
        return await call(client);
    } finally {
        client.destroy();
    }
}
