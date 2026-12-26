import {
    EC2Client,
    DescribeInstancesCommand,
    DescribeRegionsCommand,
} from '@aws-sdk/client-ec2';
import { observedAdvice } from '../domain/advice-guard';
import type { AccountFinding, AccountReport } from './cloud-account';
import { moduleFailure, notGranted } from '../domain/cloud-sign-in';

type Credentials = {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
};

const REGIONS_AT_ONCE = 5;
const PAGE = 1000;
/** Pages per region: past them the count is a floor, and the report says so. */
export const MAX_INSTANCE_PAGES = 5;
/** Instances named per row; `resource` holds the full count. */
const MAX_NAMES = 200;
/** The Security Hub control that reports the same setting, in one region. */
export const HUB_IMDS = /Instance Metadata Service Version 2|\bIMDSv2\b/i;

const FIX =
    'IMDSv2 can break software that still uses the old version, so check first: in CloudWatch, the EC2 metric MetadataNoToken counts those calls for each instance. Update what makes them. When it stays at zero, run aws ec2 modify-instance-metadata-options --http-tokens required on the instance, and set the same in the launch template that creates it. Then make it the default for new instances in each region: aws ec2 modify-instance-metadata-defaults --http-tokens required.';

/**
 * Instances that still answer IMDSv1 requests, in every region the account
 * has enabled. With IMDSv1, a web app that can be made to fetch a URL hands
 * out the credentials of the instance's role. One row for the account, never
 * one per instance: a fleet would fill the report, and its ids change with
 * every deploy. A region that does not answer is named, never clean.
 */
export async function instances(
    region: string,
    credentials: Credentials,
    abortSignal: AbortSignal,
    report: AccountReport,
) {
    const client = (r: string) =>
        new EC2Client({ region: r, credentials, maxAttempts: 3 });
    const home = client(region);
    try {
        const { Regions = [] } = await home.send(
            new DescribeRegionsCommand({}),
            { abortSignal },
        );
        const names = Regions.map((r) => r.RegionName).filter(
            (r): r is string => !!r,
        );
        const queue = [...names];
        const notRead: string[] = [];
        const withRole: string[] = [];
        const noRole: string[] = [];
        const cut = { regions: 0 };
        let refused: unknown;
        const worker = async () => {
            for (let r = queue.shift(); r; r = queue.shift()) {
                const ec2 = client(r);
                try {
                    let NextToken: string | undefined;
                    let pages = 0;
                    do {
                        const page = await ec2.send(
                            new DescribeInstancesCommand({
                                Filters: [
                                    {
                                        Name: 'metadata-options.http-tokens',
                                        Values: ['optional'],
                                    },
                                    {
                                        Name: 'metadata-options.http-endpoint',
                                        Values: ['enabled'],
                                    },
                                    {
                                        Name: 'instance-state-name',
                                        Values: [
                                            'pending',
                                            'running',
                                            'stopping',
                                            'stopped',
                                        ],
                                    },
                                ],
                                MaxResults: PAGE,
                                NextToken,
                            }),
                            { abortSignal },
                        );
                        pages++;
                        for (const i of (page.Reservations ?? []).flatMap(
                            (x) => x.Instances ?? [],
                        ))
                            (i.IamInstanceProfile ? withRole : noRole).push(
                                `${i.InstanceId} (${r})`,
                            );
                        NextToken = page.NextToken || undefined;
                    } while (NextToken && pages < MAX_INSTANCE_PAGES);
                    if (NextToken) cut.regions++;
                } catch (error) {
                    refused ??= error;
                    notRead.push(r);
                } finally {
                    ec2.destroy();
                }
            }
        };
        await Promise.all(
            Array.from({ length: REGIONS_AT_ONCE }, () => worker()),
        );
        // No region answered: the module was not read.
        if (!names.length || notRead.length === names.length)
            throw refused ?? new Error('No region answered');
        const capped = cut.regions > 0;
        report.instances = {
            regions: names.length,
            notRead: notRead.sort(),
            ...(capped && { capped: true as const }),
        };
        const add = (
            found: string[],
            severity: AccountFinding['severity'],
            title: string,
            detail: string,
        ) => {
            if (!found.length) return;
            found.sort();
            report.findings.push({
                module: 'instances',
                source: 'EC2',
                kind: 'account',
                severity,
                title,
                resource:
                    found.length === 1
                        ? found[0]
                        : `${capped ? 'at least ' : ''}${found.length} instances`,
                ...(found.length > 1 && {
                    resources: found.slice(0, MAX_NAMES),
                }),
                detail,
                fix: { text: observedAdvice(FIX) },
            });
        };
        add(
            withRole,
            'high',
            'Instances with a role still accept IMDSv1',
            'If an app on one of these instances can be made to fetch a URL, an attacker can read the credentials of its role and use them from outside. Kodus did not check which app runs on each one.',
        );
        add(
            noRole,
            'low',
            'Instances without a role still accept IMDSv1',
            'These instances have no role, so there are no credentials to take today. That changes as soon as one gets a role.',
        );
        report.modules.instances = 'read';
    } catch (error) {
        report.modules.instances = moduleFailure(error);
    } finally {
        home.destroy();
    }
}

/** Whether the role holds the grant: both calls every read makes. */
export async function instancesGranted(
    region: string,
    credentials: Credentials,
    abortSignal: AbortSignal,
) {
    const ec2 = new EC2Client({ region, credentials, maxAttempts: 2 });
    try {
        await ec2.send(new DescribeRegionsCommand({}), { abortSignal });
        await ec2.send(new DescribeInstancesCommand({ MaxResults: 5 }), {
            abortSignal,
        });
        return true;
    } catch (error) {
        return notGranted(error);
    } finally {
        ec2.destroy();
    }
}
