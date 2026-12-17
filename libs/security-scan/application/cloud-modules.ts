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
    CostExplorerClient,
    GetAnomaliesCommand,
} from '@aws-sdk/client-cost-explorer';
import {
    modulesOf,
    type CloudConnection,
    type CloudModule,
} from '../domain/cloud-connection';
import { authenticate, awsCredentials, readStorage } from './cloud-read';

export type ModuleState = Partial<Record<CloudModule, boolean>>;

/**
 * Which enabled modules the provider grants, each proven by one read-only call.
 * Posture with listed names needs every name readable; without a list, the
 * account listing (AWS) or the identity (Google Cloud, Azure). A failed call
 * leaves its module off and never blocks the others.
 */
export async function checkModules(
    profile: CloudConnection,
): Promise<{ modules: ModuleState; observed: number }> {
    const enabled = modulesOf(profile);
    const wanted = enabled.length ? enabled : (['posture'] as CloudModule[]);
    let observed = 0;
    const modules: ModuleState = {};
    if (profile.buckets.length) {
        const values = await readStorage(profile);
        observed = [...values.values()].filter((v) => v !== 'unknown').length;
        modules.posture = observed === profile.buckets.length;
    }
    // Made before modules: its role reads named buckets' versioning only, so the identity is the proof.
    if (!enabled.length && !profile.buckets.length) {
        modules.posture = await authenticate(profile);
        return { modules, observed };
    }
    if (profile.provider !== 'aws') {
        if (!profile.buckets.length)
            modules.posture = await authenticate(profile);
        return { modules, observed };
    }
    const signal = AbortSignal.timeout(20000);
    const sts = new STSClient({ region: profile.region, maxAttempts: 2 });
    try {
        const c = await awsCredentials(profile, sts, signal);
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
        if (wanted.includes('cost'))
            modules.cost = await probe(() =>
                // Cost Explorer answers in us-east-1 only; each request costs the account US$0.01.
                use(
                    new CostExplorerClient({
                        region: 'us-east-1',
                        credentials,
                        maxAttempts: 1,
                    }),
                    (ce) =>
                        ce.send(
                            new GetAnomaliesCommand({
                                DateInterval: { StartDate: day(-1) },
                                MaxResults: 1,
                            }),
                            { abortSignal: signal },
                        ),
                ),
            );
    } catch {
        for (const m of wanted) modules[m] ??= false;
    } finally {
        sts.destroy();
    }
    for (const m of wanted) modules[m] ??= false;
    return { modules, observed };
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
function day(offset: number) {
    return new Date(Date.now() + offset * 86_400_000)
        .toISOString()
        .slice(0, 10);
}
