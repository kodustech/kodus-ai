import {
    DescribeImagesCommand,
    DescribeNetworkInterfacesCommand,
    DescribeRegionsCommand,
    DescribeSecurityGroupsCommand,
    DescribeSnapshotsCommand,
    EC2Client,
    type IpPermission,
    type NetworkInterface,
} from '@aws-sdk/client-ec2';
import { observedAdvice } from '../domain/advice-guard';
import { moduleFailure, notGranted } from '../domain/cloud-sign-in';
import type { AccountFinding, AccountReport } from './cloud-account';

type Credentials = {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
};

const REGIONS_AT_ONCE = 5;
const PAGE = 1000;
/** Pages per list and region: past them the count is a floor. */
export const MAX_NETWORK_PAGES = 5;
const MAX_NAMES = 200;

/** Ports that log a person in to a server. */
const LOGIN_PORTS = [22, 23, 3389, 5985, 5986];
/** Databases, caches, queues and control panels: none is meant for the internet. */
const SERVICE_PORTS = [
    445, 1433, 1521, 2049, 2375, 2379, 3306, 5432, 5439, 5601, 5672, 5984, 6379,
    6443, 8500, 9042, 9092, 9200, 9300, 10250, 11211, 15672, 27017,
];
/** A range this wide opens services nobody chose to publish. */
const WIDE = 1000;

export type Opening = 'all' | 'service' | 'login';

/**
 * What a rule open to the whole internet lets in, worst first. Web ports and
 * single application ports say nothing: serving them is what they are for.
 */
export function openings(
    permissions: IpPermission[] = [],
    family: 4 | 6 = 4,
): Set<Opening> {
    const found = new Set<Opening>();
    for (const p of permissions) {
        const world =
            family === 4
                ? p.IpRanges?.some((r) => r.CidrIp === '0.0.0.0/0')
                : p.Ipv6Ranges?.some((r) => r.CidrIpv6 === '::/0');
        if (!world) continue;
        if (p.IpProtocol === '-1') {
            found.add('all');
            continue;
        }
        if (p.IpProtocol !== 'tcp' && p.IpProtocol !== '6') continue;
        const from = p.FromPort ?? 0;
        const to = p.ToPort ?? 65535;
        const holds = (port: number) => port >= from && port <= to;
        if (to - from >= WIDE) found.add('all');
        else {
            if (SERVICE_PORTS.some(holds)) found.add('service');
            if (LOGIN_PORTS.some(holds)) found.add('login');
        }
    }
    return found;
}

/** Whether a rule open to the whole internet lets any TCP port in. */
const anyTcp = (permissions: IpPermission[] = []) =>
    permissions.some(
        (p) =>
            ['-1', 'tcp', '6'].includes(p.IpProtocol ?? '') &&
            p.IpRanges?.some((r) => r.CidrIp === '0.0.0.0/0'),
    );

/** A load balancer answers only on its listeners, whatever its group opens. */
const isBalancer = (i: NetworkInterface) =>
    i.RequesterId === 'amazon-elb' ||
    /load_balancer/.test(i.InterfaceType ?? '') ||
    /^ELB /.test(i.Description ?? '');
const isDatabase = (i: NetworkInterface) =>
    i.RequesterId === 'amazon-rds' || i.Description === 'RDSNetworkInterface';

/** Reads every page of a list, up to the cap. */
async function pages<T>(
    read: (token?: string) => Promise<{ items?: T[]; next?: string }>,
): Promise<{ items: T[]; capped: boolean }> {
    const items: T[] = [];
    let token: string | undefined;
    let n = 0;
    do {
        const page = await read(token);
        items.push(...(page.items ?? []));
        token = page.next || undefined;
    } while (token && ++n < MAX_NETWORK_PAGES);
    return { items, capped: !!token };
}

type Row = {
    key: string;
    kind: AccountFinding['kind'];
    severity: AccountFinding['severity'];
    noun: string;
    title: string;
    detail: string;
    fix: string;
};

const NOT_CHECKED =
    ' Kodus read addresses and security groups; it did not connect, and did not read route tables or network ACLs.';
const CLOSE =
    'If nothing outside your network needs these ports, limit the source of the security group rule to your own addresses.';

/** One row per check, never one per server. */
const ROWS: Row[] = [
    {
        key: 'database',
        kind: 'exposure',
        severity: 'critical',
        noun: 'database addresses',
        title: 'A managed database accepts connections from the whole internet',
        detail:
            'It has a public address and a rule open to everyone, so only its password protects the data.' +
            NOT_CHECKED,
        fix: 'If only your own servers use it, set the database to not publicly accessible and allow only their security group. Check first what connects from outside.',
    },
    {
        key: 'service',
        kind: 'exposure',
        severity: 'high',
        noun: 'servers',
        title: 'Database or internal service ports are open to the whole internet',
        detail:
            'These ports belong to databases, caches, queues and control panels, which attackers scan for all day.' +
            NOT_CHECKED,
        fix: CLOSE,
    },
    {
        key: 'login',
        kind: 'exposure',
        severity: 'high',
        noun: 'servers',
        title: 'Remote login is open to the whole internet',
        detail:
            'Anyone can try to log in over SSH or Remote Desktop: one weak password or old version is enough.' +
            NOT_CHECKED,
        fix: 'Session Manager reaches a server with no open port. If you cannot use it, limit the source of the rule to your own addresses.',
    },
    {
        key: 'all',
        kind: 'exposure',
        severity: 'high',
        noun: 'servers',
        title: 'Almost every port is open to the whole internet',
        detail:
            'Whatever starts on these servers is published at once, even by mistake.' +
            NOT_CHECKED,
        fix: 'List the ports that must be public and open only those. If a port only serves your own network, limit its source to it.',
    },
    {
        key: 'ipv6',
        kind: 'account',
        severity: 'medium',
        noun: 'servers',
        title: 'Sensitive ports may be open to the internet over IPv6',
        detail: 'A rule lets every IPv6 address in. Whether the network routes it in was not read.',
        fix: CLOSE,
    },
    {
        key: 'idle',
        kind: 'account',
        severity: 'low',
        noun: 'security groups',
        title: 'Open security group rules not in use yet',
        detail: 'Nothing with a public address uses these groups today. The day something does, it is exposed at once.',
        fix: CLOSE,
    },
    {
        key: 'snapshot',
        kind: 'exposure',
        severity: 'critical',
        noun: 'disk snapshots',
        title: 'Disk snapshots are shared with everyone',
        detail: 'Anyone with an AWS account can copy these disks and read what is on them.',
        fix: 'Make each snapshot private in its sharing settings. If one held secrets or customer data, treat them as leaked.',
    },
    {
        key: 'image',
        kind: 'exposure',
        severity: 'medium',
        noun: 'server images',
        title: 'Server images (AMIs) are shared with everyone',
        detail: 'Anyone with an AWS account can start these images and read what is inside. Some teams publish images on purpose.',
        fix: 'If you did not mean to publish an image, make it private in its launch permissions.',
    },
];

/**
 * What the account shows to the internet, in every region it has enabled:
 * servers and databases with a public address behind a rule open to everyone,
 * and disks and images shared with everyone. Settings only: it never connects
 * to an address. An open rule nothing public uses is a low row, not an
 * exposure. A region that does not answer in full is named, never clean.
 */
export async function network(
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
        const found = new Map<string, Set<string>>();
        let capped = false;
        let refused: unknown;
        const add = (key: string, name: string) =>
            found.set(key, (found.get(key) ?? new Set()).add(name));

        const readRegion = async (r: string) => {
            const ec2 = client(r);
            const send = { abortSignal };
            const interfaces = (Name: string) =>
                pages<NetworkInterface>(async (NextToken) => {
                    const p = await ec2.send(
                        new DescribeNetworkInterfacesCommand({
                            Filters: [{ Name, Values: ['*'] }],
                            MaxResults: PAGE,
                            NextToken,
                        }),
                        send,
                    );
                    return { items: p.NetworkInterfaces, next: p.NextToken };
                });
            const groupsOpenTo = (Name: string, cidr: string) =>
                pages(async (NextToken) => {
                    const p = await ec2.send(
                        new DescribeSecurityGroupsCommand({
                            Filters: [{ Name, Values: [cidr] }],
                            MaxResults: PAGE,
                            NextToken,
                        }),
                        send,
                    );
                    return { items: p.SecurityGroups, next: p.NextToken };
                });
            try {
                const [v4, v6, open4, open6, snapshots, images] =
                    await Promise.all([
                        interfaces('association.public-ip'),
                        interfaces('ipv6-addresses.ipv6-address'),
                        groupsOpenTo('ip-permission.cidr', '0.0.0.0/0'),
                        groupsOpenTo('ip-permission.ipv6-cidr', '::/0'),
                        pages(async (NextToken) => {
                            const p = await ec2.send(
                                new DescribeSnapshotsCommand({
                                    OwnerIds: ['self'],
                                    RestorableByUserIds: ['all'],
                                    MaxResults: PAGE,
                                    NextToken,
                                }),
                                send,
                            );
                            return { items: p.Snapshots, next: p.NextToken };
                        }),
                        pages(async (NextToken) => {
                            const p = await ec2.send(
                                new DescribeImagesCommand({
                                    Owners: ['self'],
                                    Filters: [
                                        { Name: 'is-public', Values: ['true'] },
                                    ],
                                    MaxResults: PAGE,
                                    NextToken,
                                }),
                                send,
                            );
                            return { items: p.Images, next: p.NextToken };
                        }),
                    ]);
                if (
                    [v4, v6, open4, open6, snapshots, images].some(
                        (l) => l.capped,
                    )
                )
                    capped = true;
                const at = (name?: string) => `${name} (${r})`;
                const groups = new Map(
                    [...open4.items, ...open6.items].map((g) => [g.GroupId, g]),
                );
                const rulesOf = (i: NetworkInterface) =>
                    (i.Groups ?? []).flatMap(
                        (g) => groups.get(g.GroupId)?.IpPermissions ?? [],
                    );
                const nameOf = (i: NetworkInterface) =>
                    at(i.Attachment?.InstanceId ?? i.NetworkInterfaceId);
                const used = new Set<string | undefined>();
                for (const i of v4.items) {
                    for (const g of i.Groups ?? []) used.add(g.GroupId);
                    if (isBalancer(i)) continue;
                    const rules = rulesOf(i);
                    if (isDatabase(i)) {
                        if (anyTcp(rules)) add('database', nameOf(i));
                        continue;
                    }
                    const o = openings(rules);
                    // Every port open says it all: no second row for it.
                    if (o.has('all')) add('all', nameOf(i));
                    else for (const kind of o) add(kind, nameOf(i));
                }
                for (const i of v6.items) {
                    for (const g of i.Groups ?? []) used.add(g.GroupId);
                    if (!isBalancer(i) && openings(rulesOf(i), 6).size)
                        add('ipv6', nameOf(i));
                }
                for (const g of groups.values())
                    if (
                        !used.has(g.GroupId) &&
                        // A cut list of addresses cannot show a group is idle.
                        !v4.capped &&
                        !v6.capped &&
                        (openings(g.IpPermissions).size ||
                            openings(g.IpPermissions, 6).size)
                    )
                        add('idle', at(g.GroupId));
                for (const s of snapshots.items)
                    add('snapshot', at(s.SnapshotId));
                for (const m of images.items) add('image', at(m.ImageId));
            } catch (error) {
                refused ??= error;
                notRead.push(r);
            } finally {
                ec2.destroy();
            }
        };
        const worker = async () => {
            for (let r = queue.shift(); r; r = queue.shift())
                await readRegion(r);
        };
        await Promise.all(
            Array.from({ length: REGIONS_AT_ONCE }, () => worker()),
        );
        // No region answered: the module was not read.
        if (!names.length || notRead.length === names.length)
            throw refused ?? new Error('No region answered');
        report.network = {
            regions: names.length,
            notRead: notRead.sort(),
            ...(capped ? { capped: true as const } : {}),
        };
        for (const row of ROWS) {
            const list = [...(found.get(row.key) ?? [])].sort();
            if (!list.length) continue;
            report.findings.push({
                module: 'network',
                source: 'EC2',
                kind: row.kind,
                severity: row.severity,
                title: row.title,
                resource:
                    list.length === 1
                        ? list[0]
                        : `${capped ? 'at least ' : ''}${list.length} ${row.noun}`,
                ...(list.length > 1
                    ? { resources: list.slice(0, MAX_NAMES) }
                    : {}),
                detail: row.detail,
                fix: { text: observedAdvice(row.fix) },
            });
        }
        report.modules.network = 'read';
    } catch (error) {
        report.modules.network = moduleFailure(error);
    } finally {
        home.destroy();
    }
}

/** Whether the role holds the grant: one call of each kind. */
export async function networkGranted(
    region: string,
    credentials: Credentials,
    abortSignal: AbortSignal,
) {
    const ec2 = new EC2Client({ region, credentials, maxAttempts: 2 });
    const send = { abortSignal };
    try {
        await Promise.all([
            ec2.send(new DescribeRegionsCommand({}), send),
            ec2.send(
                new DescribeNetworkInterfacesCommand({ MaxResults: 5 }),
                send,
            ),
            ec2.send(
                new DescribeSecurityGroupsCommand({ MaxResults: 5 }),
                send,
            ),
            ec2.send(
                new DescribeSnapshotsCommand({
                    OwnerIds: ['self'],
                    MaxResults: 5,
                }),
                send,
            ),
            ec2.send(
                new DescribeImagesCommand({ Owners: ['self'], MaxResults: 5 }),
                send,
            ),
        ]);
        return true;
    } catch (error) {
        return notGranted(error);
    } finally {
        ec2.destroy();
    }
}
