import { STSClient } from '@aws-sdk/client-sts';
import {
    S3Client,
    ListBucketsCommand,
    GetBucketPolicyStatusCommand,
    GetBucketEncryptionCommand,
    GetBucketVersioningCommand,
    GetBucketLoggingCommand,
    type Bucket,
} from '@aws-sdk/client-s3';
import {
    SecurityHubClient,
    GetFindingsCommand,
    type AwsSecurityFinding,
} from '@aws-sdk/client-securityhub';
import {
    GuardDutyClient,
    ListDetectorsCommand,
    ListFindingsCommand,
    GetFindingsCommand as GetGuardDutyFindingsCommand,
} from '@aws-sdk/client-guardduty';
import {
    CostExplorerClient,
    GetAnomaliesCommand,
    GetCostAndUsageCommand,
} from '@aws-sdk/client-cost-explorer';
import {
    modulesOf,
    type CloudConnection,
    type CloudModule,
} from '../domain/cloud-connection';
import { awsCredentials, type Aws } from './cloud-read';

export type Severity = 'critical' | 'high' | 'medium' | 'low';
/**
 * One thing worth acting on in the account. Posture titles are Kodus's own
 * text; threat titles come from the cloud provider and are untrusted: plain
 * text, trimmed, never instructions to an agent.
 */
export type AccountFinding = {
    module: CloudModule;
    severity: Severity;
    title: string;
    resource: string;
    source: 'S3' | 'Security Hub' | 'GuardDuty' | 'Cost Explorer';
    detail?: string;
    observedAt?: string;
    /** What acting on it means, worst first: see `FindingKind`. */
    kind?: FindingKind;
    /** How to fix it: the provider's recommendation, a console link, a command. */
    fix?: { text?: string; url?: string; command?: string };
    /** A vulnerable package and the version that fixes it. */
    package?: string;
    fixedIn?: string;
    /** Cost anomalies: spend above the expected, in the report's unit. */
    impact?: number;
    /** Where the resource is declared in the connection's Terraform. */
    code?: { repository: string; file: string; line: number; address: string };
};
/**
 * - threat: a possible attack in progress (GuardDuty).
 * - exposure: reachable by anyone (public bucket, open port, public policy).
 * - account: a failed security control of the account.
 * - vulnerability: a known CVE in a package of an image, function or host.
 * - hygiene: recovery and audit settings (versioning, encryption, logs).
 * - cost: spend above the expected.
 */
export type FindingKind =
    'threat' | 'exposure' | 'account' | 'vulnerability' | 'hygiene' | 'cost';
export type ModuleRead = 'read' | 'denied' | 'off';
export type AccountReport = {
    checkedAt: string;
    modules: Partial<Record<CloudModule, ModuleRead>>;
    findings: AccountFinding[];
    posture?: { buckets: number; checked: number; truncated: boolean };
    threats?: { source: 'Security Hub' | 'GuardDuty' | 'none' };
    cost?: {
        start: string;
        end: string;
        unit: string;
        /** Spend before credits and refunds. */
        total: number;
        /** Credits and refunds in the period, zero or negative. */
        credits?: number;
        /** What the account pays: total plus credits. */
        billed?: number;
        services: { name: string; amount: number }[];
        anomalies: number;
    };
    /** When Cost Explorer was last called for this report's cost. */
    costReadAt?: string;
    /**
     * Set when the cloud refused the sign-in itself, so no module was read:
     * the error name it answered (e.g. InvalidIdentityToken, AccessDenied).
     */
    signIn?: { error: string };
    /**
     * The connection's Terraform, when it names one: files read, findings
     * traced to a declaration, and whether some file could not be read.
     */
    code?: { files: number; mapped: number; partial: boolean };
};
/** Cost Explorer is read at most once a day per connection. */
export const COST_TTL_MS = 24 * 60 * 60 * 1000;

/** Buckets checked per run; larger accounts say how many were left out. */
export const MAX_BUCKETS = 100;
const POSTURE_CONCURRENCY = 8;
const MAX_THREATS = 100;
const order: Record<Severity, number> = {
    critical: 0,
    high: 1,
    medium: 2,
    low: 3,
};

/**
 * Reads what the connection's modules allow in its account, read-only, and
 * returns findings. A module the cloud refuses is reported as denied, never
 * as clean. A cost read from the last day is reused, so Cost Explorer
 * (US$0.01 a request) is called at most once a day.
 */
export async function readAccount(
    profile: CloudConnection,
    options: { previous?: AccountReport; signal?: AbortSignal } = {},
): Promise<AccountReport> {
    const enabled = modulesOf(profile);
    const report: AccountReport = {
        checkedAt: new Date().toISOString(),
        modules: {},
        findings: [],
    };
    if (profile.provider !== 'aws' || !enabled.length) return report;
    const timeout = AbortSignal.timeout(90_000);
    const signal = options.signal
        ? AbortSignal.any([timeout, options.signal])
        : timeout;
    const sts = new STSClient({ region: profile.region, maxAttempts: 2 });
    let c: Awaited<ReturnType<typeof awsCredentials>>;
    try {
        c = await awsCredentials(profile, sts, signal);
    } catch (error) {
        sts.destroy();
        report.signIn = {
            error: untrusted((error as Error)?.name || 'Error').slice(0, 80),
        };
        return report;
    }
    try {
        const credentials = {
            accessKeyId: c.AccessKeyId,
            secretAccessKey: c.SecretAccessKey,
            sessionToken: c.SessionToken,
        };
        const tasks: Promise<void>[] = [];
        if (enabled.includes('posture'))
            tasks.push(posture(profile, credentials, signal, report));
        if (enabled.includes('threats'))
            tasks.push(threats(profile, credentials, signal, report));
        if (enabled.includes('cost')) {
            const previous = options.previous;
            if (
                // A cost read before credits were kept apart is read again.
                previous?.cost?.credits !== undefined &&
                Date.now() -
                    Date.parse(previous.costReadAt ?? previous.checkedAt) <
                    COST_TTL_MS
            ) {
                report.cost = previous.cost;
                report.costReadAt = previous.costReadAt ?? previous.checkedAt;
                report.modules.cost = 'read';
                report.findings.push(
                    ...previous.findings.filter((f) => f.module === 'cost'),
                );
            } else tasks.push(cost(credentials, signal, report));
        }
        await Promise.all(tasks);
    } catch {
        for (const m of enabled) report.modules[m] ??= 'denied';
    } finally {
        sts.destroy();
    }
    report.findings.sort((a, b) => order[a.severity] - order[b.severity]);
    return report;
}

type Credentials = {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken: string;
};

async function posture(
    profile: Aws,
    credentials: Credentials,
    signal: AbortSignal,
    report: AccountReport,
) {
    const owner = profile.roleArn.split(':')[4];
    const s3 = new S3Client({
        region: profile.region,
        credentials,
        followRegionRedirects: true,
        maxAttempts: 2,
    });
    try {
        let names: string[];
        let total: number;
        if (profile.buckets.length) {
            names = profile.buckets.slice(0, MAX_BUCKETS);
            total = profile.buckets.length;
        } else {
            const all: Bucket[] = [];
            let token: string | undefined;
            do {
                const page = await s3.send(
                    new ListBucketsCommand({
                        MaxBuckets: 1000,
                        ContinuationToken: token,
                    }),
                    { abortSignal: signal },
                );
                all.push(...(page.Buckets ?? []));
                token = page.ContinuationToken;
            } while (token && all.length < 10_000);
            total = all.length;
            names = all
                .map((b) => b.Name)
                .filter((n): n is string => !!n)
                .slice(0, MAX_BUCKETS);
        }
        let checked = 0;
        const queue = [...names];
        const worker = async () => {
            for (let Bucket = queue.shift(); Bucket; Bucket = queue.shift()) {
                if (signal.aborted) return;
                const found = await checkBucket(s3, Bucket, owner, signal);
                if (found) {
                    checked++;
                    report.findings.push(...found);
                }
            }
        };
        await Promise.all(
            Array.from({ length: POSTURE_CONCURRENCY }, () => worker()),
        );
        report.posture = {
            buckets: total,
            checked,
            truncated: total > names.length,
        };
        report.modules.posture = checked || !names.length ? 'read' : 'denied';
    } catch {
        report.modules.posture = 'denied';
    } finally {
        s3.destroy();
    }
}

/** The bucket's findings, or undefined when none of its settings could be read. */
async function checkBucket(
    s3: S3Client,
    Bucket: string,
    owner: string,
    abortSignal: AbortSignal,
): Promise<AccountFinding[] | undefined> {
    const input = { Bucket, ExpectedBucketOwner: owner };
    const read = <T>(p: Promise<T>) =>
        p.then(
            (value) => ({ ok: true as const, value }),
            (error: { name?: string }) => ({
                ok: false as const,
                name: error?.name,
            }),
        );
    const [status, encryption, versioning, logging] = await Promise.all([
        read(s3.send(new GetBucketPolicyStatusCommand(input), { abortSignal })),
        read(s3.send(new GetBucketEncryptionCommand(input), { abortSignal })),
        read(s3.send(new GetBucketVersioningCommand(input), { abortSignal })),
        read(s3.send(new GetBucketLoggingCommand(input), { abortSignal })),
    ]);
    // No policy is not public; any other failure is not a finding.
    const failure = (r: { ok: boolean; name?: string }) =>
        r.ok ? undefined : r.name;
    const noPolicy = failure(status) === 'NoSuchBucketPolicy';
    const noEncryption =
        failure(encryption) ===
        'ServerSideEncryptionConfigurationNotFoundError';
    if (
        !status.ok &&
        !noPolicy &&
        !encryption.ok &&
        !noEncryption &&
        !versioning.ok &&
        !logging.ok
    )
        return undefined;
    const findings: AccountFinding[] = [];
    const consoleUrl = (tab: string) =>
        `https://s3.console.aws.amazon.com/s3/buckets/${encodeURIComponent(Bucket)}?tab=${tab}`;
    const add = (
        severity: Severity,
        title: string,
        detail: string,
        kind: FindingKind,
        fix: AccountFinding['fix'],
    ) =>
        findings.push({
            module: 'posture',
            severity,
            title,
            resource: Bucket,
            source: 'S3',
            detail,
            kind,
            fix,
        });
    if (status.ok && status.value.PolicyStatus?.IsPublic)
        add(
            'critical',
            'Bucket is public',
            'Its bucket policy grants access to anyone.',
            'exposure',
            {
                text: 'Turn on Block Public Access. If the bucket serves a public site, put CloudFront with origin access control in front of it first, or the site goes down.',
                url: consoleUrl('permissions'),
                command: `aws s3api put-public-access-block --bucket ${Bucket} --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true`,
            },
        );
    if (noEncryption)
        add(
            'medium',
            'Default encryption is off',
            'New objects are not encrypted by default.',
            'hygiene',
            {
                text: 'Set SSE-S3 (or SSE-KMS) as the default encryption. Existing objects keep their current encryption.',
                url: consoleUrl('properties'),
                command: `aws s3api put-bucket-encryption --bucket ${Bucket} --server-side-encryption-configuration '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'`,
            },
        );
    if (versioning.ok && versioning.value.Status !== 'Enabled')
        add(
            'medium',
            versioning.value.Status === 'Suspended'
                ? 'Versioning is suspended'
                : 'Versioning is off',
            'A deleted or overwritten object cannot be recovered.',
            'hygiene',
            {
                text: 'Turn on versioning, with a lifecycle rule that expires old versions so storage does not grow without limit. Skip buckets that only hold rebuildable data (caches, build artifacts).',
                url: consoleUrl('properties'),
                command: `aws s3api put-bucket-versioning --bucket ${Bucket} --versioning-configuration Status=Enabled`,
            },
        );
    if (logging.ok && !logging.value.LoggingEnabled)
        add(
            'low',
            'Access logging is off',
            'Requests to this bucket leave no access log for investigations.',
            'hygiene',
            {
                text: 'Send server access logs to a separate log bucket. Worth it for buckets with sensitive or customer data; optional for the rest.',
                url: consoleUrl('properties'),
            },
        );
    return findings;
}

async function threats(
    profile: Aws,
    credentials: Credentials,
    abortSignal: AbortSignal,
    report: AccountReport,
) {
    const region = profile.region;
    const hub = new SecurityHubClient({ region, credentials, maxAttempts: 2 });
    try {
        const severities = ['CRITICAL', 'HIGH', 'MEDIUM'].map((Value) => ({
            Value,
            Comparison: 'EQUALS' as const,
        }));
        const base = {
            RecordState: [{ Value: 'ACTIVE', Comparison: 'EQUALS' as const }],
            WorkflowStatus: ['NEW', 'NOTIFIED'].map((Value) => ({
                Value,
                Comparison: 'EQUALS' as const,
            })),
            SeverityLabel: severities,
        };
        const product = (Comparison: 'EQUALS' | 'NOT_EQUALS') => [
            { Value: 'Security Hub', Comparison },
        ];
        // Controls and the rest apart: hundreds of CVEs would otherwise push
        // every failed account control out of the first page.
        const [controls, others] = await Promise.all(
            [
                {
                    ...base,
                    ProductName: product('EQUALS'),
                    ComplianceStatus: [
                        { Value: 'FAILED', Comparison: 'EQUALS' as const },
                    ],
                },
                { ...base, ProductName: product('NOT_EQUALS') },
            ].map((Filters) =>
                hub.send(
                    new GetFindingsCommand({
                        Filters,
                        SortCriteria: [
                            { Field: 'SeverityNormalized', SortOrder: 'desc' },
                        ],
                        MaxResults: MAX_THREATS,
                    }),
                    { abortSignal },
                ),
            ),
        );
        for (const f of [
            ...(controls.Findings ?? []),
            ...(others.Findings ?? []),
        ])
            report.findings.push(hubFinding(f));
        report.threats = { source: 'Security Hub' };
        report.modules.threats = 'read';
        return;
    } catch {
        /* Security Hub off or refused: GuardDuty next. */
    } finally {
        hub.destroy();
    }
    const gd = new GuardDutyClient({ region, credentials, maxAttempts: 2 });
    try {
        const { DetectorIds = [] } = await gd.send(
            new ListDetectorsCommand({ MaxResults: 1 }),
            { abortSignal },
        );
        const DetectorId = DetectorIds[0];
        if (!DetectorId) {
            report.threats = { source: 'none' };
            report.modules.threats = 'read';
            return;
        }
        const { FindingIds = [] } = await gd.send(
            new ListFindingsCommand({
                DetectorId,
                FindingCriteria: {
                    Criterion: {
                        'service.archived': { Equals: ['false'] },
                        'severity': { GreaterThanOrEqual: 4 },
                    },
                },
                SortCriteria: { AttributeName: 'severity', OrderBy: 'DESC' },
                MaxResults: 50,
            }),
            { abortSignal },
        );
        if (FindingIds.length) {
            const { Findings = [] } = await gd.send(
                new GetGuardDutyFindingsCommand({ DetectorId, FindingIds }),
                { abortSignal },
            );
            for (const f of Findings)
                report.findings.push({
                    module: 'threats',
                    severity:
                        (f.Severity ?? 0) >= 9
                            ? 'critical'
                            : (f.Severity ?? 0) >= 7
                              ? 'high'
                              : 'medium',
                    title: untrusted(f.Title) || 'GuardDuty finding',
                    resource: untrusted(f.Resource?.ResourceType) || 'account',
                    source: 'GuardDuty',
                    detail: untrusted(f.Type),
                    observedAt: f.UpdatedAt,
                    kind: 'threat',
                    fix: {
                        text: 'Check whether the activity is expected. If not, isolate the resource and rotate the credentials it used.',
                        url: `https://${region}.console.aws.amazon.com/guardduty/home?region=${region}#/findings`,
                    },
                });
        }
        report.threats = { source: 'GuardDuty' };
        report.modules.threats = 'read';
    } catch {
        report.modules.threats = 'denied';
    } finally {
        gd.destroy();
    }
}

const EXPOSURE =
    /\b(public|publicly|unrestricted|anonymous|internet|0\.0\.0\.0\/0|::\/0)\b/i;
/** Only links to AWS or NVD are kept: the text comes from the provider. */
export function safeUrl(value?: string) {
    try {
        const url = new URL(value ?? '');
        const host = url.hostname;
        return url.protocol === 'https:' &&
            (host === 'amazon.com' ||
                host.endsWith('.amazon.com') ||
                host.endsWith('.amazonaws.com') ||
                host === 'nvd.nist.gov')
            ? url.toString().slice(0, 500)
            : undefined;
    } catch {
        return undefined;
    }
}
function hubFinding(f: AwsSecurityFinding): AccountFinding {
    const product = untrusted(f.ProductName);
    const vulnerability = f.Vulnerabilities?.[0];
    const pkg = vulnerability?.VulnerablePackages?.[0];
    const title = untrusted(f.Title) || 'Security Hub finding';
    const kind: FindingKind =
        product === 'GuardDuty'
            ? 'threat'
            : vulnerability
              ? 'vulnerability'
              : EXPOSURE.test(title)
                ? 'exposure'
                : 'account';
    const recommendation = f.Remediation?.Recommendation;
    const fixedIn = untrusted(pkg?.FixedInVersion);
    const name = untrusted(pkg?.Name);
    const text =
        untrusted(recommendation?.Text) ||
        (name && fixedIn && fixedIn !== 'NotAvailable'
            ? `Upgrade ${name} to ${fixedIn} or later, then rebuild and redeploy.`
            : untrusted(pkg?.Remediation)) ||
        undefined;
    const url =
        safeUrl(recommendation?.Url) ??
        safeUrl(vulnerability?.ReferenceUrls?.[0]);
    return {
        module: 'threats',
        severity: label(f.Severity?.Label),
        title,
        resource: untrusted(f.Resources?.[0]?.Id) || 'account',
        source: 'Security Hub',
        detail: product,
        observedAt: f.UpdatedAt,
        kind,
        ...(text || url
            ? { fix: { ...(text ? { text } : {}), ...(url ? { url } : {}) } }
            : {}),
        ...(name ? { package: name } : {}),
        ...(fixedIn && fixedIn !== 'NotAvailable' ? { fixedIn } : {}),
    };
}

const CREDIT_TYPES = new Set(['Credit', 'Refund']);

async function cost(
    credentials: Credentials,
    abortSignal: AbortSignal,
    report: AccountReport,
) {
    // Cost Explorer answers in us-east-1 only; each request costs the account US$0.01.
    const ce = new CostExplorerClient({
        region: 'us-east-1',
        credentials,
        maxAttempts: 1,
    });
    try {
        const start = day(-30);
        const end = day(0);
        // Grouped by record type too, so credits and refunds (negative) are
        // not netted into the services: an account on credits would read ~0.
        // Each page is one more US$0.01 request: at most 3.
        const totals = new Map<string, number>();
        let credits = 0;
        let unit = 'USD';
        let token: string | undefined;
        for (let page = 0; page < 3; page++) {
            const usage = await ce.send(
                new GetCostAndUsageCommand({
                    TimePeriod: { Start: start, End: end },
                    Granularity: 'MONTHLY',
                    Metrics: ['UnblendedCost'],
                    GroupBy: [
                        { Type: 'DIMENSION', Key: 'SERVICE' },
                        { Type: 'DIMENSION', Key: 'RECORD_TYPE' },
                    ],
                    ...(token ? { NextPageToken: token } : {}),
                }),
                { abortSignal },
            );
            for (const period of usage.ResultsByTime ?? [])
                for (const g of period.Groups ?? []) {
                    const m = g.Metrics?.UnblendedCost;
                    const amount = Number(m?.Amount ?? 0);
                    unit = m?.Unit ?? unit;
                    if (CREDIT_TYPES.has(g.Keys?.[1] ?? '')) {
                        credits += amount;
                        continue;
                    }
                    const name = untrusted(g.Keys?.[0]) || 'Other';
                    totals.set(name, (totals.get(name) ?? 0) + amount);
                }
            token = usage.NextPageToken;
            if (!token) break;
        }
        const { Anomalies = [] } = await ce.send(
            new GetAnomaliesCommand({
                DateInterval: { StartDate: start },
                MaxResults: 20,
            }),
            { abortSignal },
        );
        const services = [...totals.entries()]
            .map(([name, amount]) => ({ name, amount: round(amount) }))
            .sort((a, b) => b.amount - a.amount);
        const total = round(services.reduce((sum, s) => sum + s.amount, 0));
        report.cost = {
            start,
            end,
            unit,
            total,
            credits: round(credits),
            billed: round(total + credits),
            services: services.slice(0, 10),
            anomalies: Anomalies.length,
        };
        for (const a of Anomalies) {
            const impact = round(a.Impact?.TotalImpact ?? 0);
            const cause = a.RootCauses?.[0];
            report.findings.push({
                module: 'cost',
                severity:
                    impact >= 1000 ? 'high' : impact >= 100 ? 'medium' : 'low',
                title:
                    'Cost anomaly: ' +
                    (untrusted(cause?.Service) ||
                        untrusted(a.DimensionValue) ||
                        'unknown service'),
                resource:
                    [untrusted(cause?.Region), untrusted(cause?.UsageType)]
                        .filter(Boolean)
                        .join(' · ') || 'account',
                source: 'Cost Explorer',
                detail: `About ${impact} ${unit} above the expected spend since ${a.AnomalyStartDate?.slice(0, 10) ?? start}.`,
                observedAt: a.AnomalyEndDate ?? a.AnomalyStartDate,
                kind: 'cost',
                impact,
                fix: {
                    text: 'Open the anomaly to see the usage type behind it. Expected growth: mark it as accurate so the monitor learns.',
                    url: 'https://us-east-1.console.aws.amazon.com/costmanagement/home#/anomaly-detection/overview',
                },
            });
        }
        report.costReadAt = new Date().toISOString();
        report.modules.cost = 'read';
    } catch {
        report.modules.cost = 'denied';
    } finally {
        ce.destroy();
    }
}

function label(value?: string): Severity {
    if (value === 'CRITICAL') return 'critical';
    if (value === 'HIGH') return 'high';
    if (value === 'MEDIUM') return 'medium';
    return 'low';
}
/** Cloud text is data: control characters out, length capped. */
export function untrusted(value?: string | null) {
    return (
        (value ?? '')
            // oxlint-disable-next-line no-control-regex -- stripping them is the point
            .replace(/[\u0000-\u001f\u007f]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 300)
    );
}
function round(n: number) {
    return Math.round(n * 100) / 100;
}
function day(offset: number) {
    return new Date(Date.now() + offset * 86_400_000)
        .toISOString()
        .slice(0, 10);
}
