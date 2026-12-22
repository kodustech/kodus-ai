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
 * account listing (AWS) or the identity (Google Cloud, Azure). A failed call
 * leaves its module off and never blocks the others.
 */
export async function checkModules(
    profile: CloudConnection,
    /** Named in CloudTrail beside the role session: Test connection passes 'test'. */
    label = 'test',
): Promise<{ modules: ModuleState; observed: number; signInError?: unknown }> {
    const enabled = modulesOf(profile);
    const wanted = enabled.length ? enabled : (['posture'] as CloudModule[]);
    let observed = 0;
    const modules: ModuleState = {};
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
        if (profile.provider === 'gcp' && wanted.includes('governance'))
            modules.governance = await gcpGovernanceGranted(
                profile,
                AbortSignal.timeout(20000),
            );
        return {
            modules,
            observed,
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
            call().then(
                () => true,
                () => false,
            );
        const region = profile.region;
        if (!profile.buckets.length && wanted.includes('posture'))
            modules.posture = await probe(() =>
                use(
                    new S3Client({ region, credentials, maxAttempts: 2 }),
                    (s3) =>
                        s3.send(new ListBucketsCommand({ MaxBuckets: 1 }), {
                            abortSignal: signal,
                        }),
                ),
            );
        if (wanted.includes('threats'))
            modules.threats =
                (await probe(() =>
                    use(
                        new SecurityHubClient({
                            region,
                            credentials,
                            maxAttempts: 2,
                        }),
                        (hub) =>
                            hub.send(
                                new GetFindingsCommand({ MaxResults: 1 }),
                                {
                                    abortSignal: signal,
                                },
                            ),
                    ),
                )) ||
                (await probe(() =>
                    use(
                        new GuardDutyClient({
                            region,
                            credentials,
                            maxAttempts: 2,
                        }),
                        (gd) =>
                            gd.send(
                                new ListDetectorsCommand({ MaxResults: 1 }),
                                {
                                    abortSignal: signal,
                                },
                            ),
                    ),
                ));
        if (wanted.includes('keys'))
            modules.keys = await keysGranted(credentials, signal);
        if (wanted.includes('governance'))
            modules.governance = await governanceGranted(credentials, signal);
        if (wanted.includes('instances'))
            modules.instances = await instancesGranted(
                region,
                credentials,
                signal,
            );
        if (wanted.includes('activity'))
            modules.activity = await activityGranted(
                region,
                credentials,
                signal,
            );
        if (wanted.includes('network'))
            modules.network = await networkGranted(region, credentials, signal);
        if (wanted.includes('access'))
            modules.access = await accessGranted(region, credentials, signal);
    } catch {
        for (const m of wanted) modules[m] ??= false;
    } finally {
        sts.destroy();
    }
    for (const m of wanted) modules[m] ??= false;
    return {
        modules,
        observed,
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
