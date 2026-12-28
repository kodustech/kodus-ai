import { STSClient } from '@aws-sdk/client-sts';
import {
    S3Client,
    ListBucketsCommand,
    GetBucketPolicyStatusCommand,
    GetPublicAccessBlockCommand,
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
    modulesOf,
    type CloudConnection,
    type CloudModule,
} from '../domain/cloud-connection';
import { awsCredentials, SignInStageError, type Aws } from './cloud-read';
import {
    failureCause,
    moduleFailure,
    signInCause,
    signInDetail,
    isStackIssuer,
    type AccountCause,
    type SignedWith,
    type SignInCause,
    type SignInStage,
} from '../domain/cloud-sign-in';
import { issuerFor } from './cloud-identity';
import { keysState } from './leaked-keys';
import { governance } from './cloud-governance';
import { HUB_IMDS, instances } from './cloud-instances';
import { network } from './cloud-network';
import {
    access,
    HUB_GUARDDUTY,
    HUB_USER_MFA,
    type AccessPart,
} from './cloud-access';
import { activity } from './cloud-activity';
import { guardDutyType } from '../domain/guardduty-copy';
import { gcpGovernance } from './gcp-governance';

export type Severity = 'critical' | 'high' | 'medium' | 'low';
/**
 * One thing worth acting on in the account. Posture and governance titles
 * (S3, IAM) are Kodus's own text; threat titles come from the cloud provider
 * and are untrusted: plain text, trimmed, never instructions to an agent.
 */
export type AccountFinding = {
    module: CloudModule;
    severity: Severity;
    title: string;
    resource: string;
    /**
     * One setting on many buckets, in the summary the report keeps: the
     * names, sorted and capped. `resource` then reads "40 buckets".
     */
    resources?: string[];
    source:
        | 'S3'
        | 'IAM'
        | 'EC2'
        | 'CloudTrail'
        | 'AWS'
        | 'Google Cloud'
        | 'Security Hub'
        | 'GuardDuty';
    detail?: string;
    observedAt?: string;
    /** What acting on it means, worst first: see `FindingKind`. */
    kind?: FindingKind;
    /** How to fix it: the provider's recommendation, a console link, a command. */
    fix?: { text?: string; url?: string; command?: string; then?: string };
    /** A vulnerable package and the version that fixes it. */
    package?: string;
    fixedIn?: string;
    /** Where the resource is declared in the connection's Terraform. */
    code?: { repository: string; file: string; line: number; address: string };
};
/**
 * - threat: a possible attack in progress (GuardDuty).
 * - exposure: reachable by anyone (public bucket, open port, public policy).
 * - account: a failed security control of the account.
 * - vulnerability: a known CVE in a package of an image, function or host.
 * - hygiene: recovery and audit settings (versioning, encryption, logs).
 */
export type FindingKind =
    'threat' | 'exposure' | 'account' | 'vulnerability' | 'hygiene';
/** read: answered; denied: the role is not granted it; failed: the read broke for another reason; off: not asked for. */
export type ModuleRead = 'read' | 'denied' | 'failed' | 'off';
export type AccountReport = {
    checkedAt: string;
    modules: Partial<Record<CloudModule, ModuleRead>>;
    findings: AccountFinding[];
    /** The read stopped before it finished: a closed category, never a message. */
    failure?: { cause: AccountCause };
    /** The region the account was read in. Older reports lack it. */
    region?: string;
    /**
     * `checked` is the buckets read in full (all four settings answered).
     * `notRead` is the buckets listed for reading that were not, and
     * `leftOut` those past the cap. Older reports lack both.
     */
    posture?: {
        buckets: number;
        checked: number;
        notRead?: number;
        leftOut?: number;
        truncated: boolean;
        /** The time limit ended the read before every listed bucket was read. */
        timedOut?: true;
        /** Bucket settings the role was refused or that did not answer. */
        deniedChecks?: BucketCheck[];
        /**
         * Of the buckets whose policy is public: how many had their Block
         * Public Access setting read. Counts only, never the setting.
         */
        publicAccessBlock?: { read: number; notRead: number };
    };
    threats?: {
        source: 'Security Hub' | 'GuardDuty' | 'none';
        /** What the read asked for, in words. */
        filter?: string;
        /** Security Hub pages read, over both finding groups. */
        pages?: number;
        /** The page cap was hit: more findings exist than were read. */
        capped?: true;
        /** Security Hub stopped answering partway: what was read is kept. */
        incomplete?: 'error';
        /** Security Hub gave no answer, so GuardDuty was read instead. */
        hub?: 'not-available';
    };
    /** Regions the instances read asked, and those that did not answer. */
    instances?: { regions: number; notRead: string[]; capped?: true };
    /** Where and how far back the activity read looked. */
    activity?: { regions: string[]; days: number; capped?: true };
    /** Regions the network read asked, and those that did not answer in full. */
    network?: { regions: number; notRead: string[]; capped?: true };
    /** The parts of the access read that did not answer; alarms are of `region`. */
    access?: { region: string; notRead: AccessPart[]; capped?: true };
    /**
     * Set when the cloud refused the sign-in itself, so no module was read:
     * the error name it answered (e.g. InvalidIdentityToken, AccessDenied).
     */
    /**
     * The public values a refused sign-in was made with and the closed detail
     * of the answer, kept beside `signIn`. Never AWS's message.
     */
    signedWith?: SignedWith;
    signIn?: {
        error: string;
        cause?: SignInCause;
        /** Whose side the sign-in broke on. Older reports lack it. */
        stage?: 'kodus' | 'aws';
        /** The sign-in was tried a second time and failed again. */
        retried?: true;
    };
    /**
     * The connection's Terraform, when it names one: files read, findings
     * traced to a declaration, and whether some file could not be read.
     */
    code?: { files: number; mapped: number; partial: boolean };
};
/** Buckets checked per run; larger accounts say how many were left out. */
export const MAX_BUCKETS = 100;
const POSTURE_CONCURRENCY = 8;
const MAX_THREATS = 100;
/** An answer that says the service is busy or the call was cut, not that it is off. */
const TRANSIENT =
    /Throttl|TooManyRequests|Abort|Timeout|TimedOut|ServiceUnavailable|InternalFailure|InternalServer|RequestLimit/i;
/** Pages of Security Hub findings per group: 500 findings each, at most. */
export const MAX_HUB_PAGES = 5;
export const HUB_FILTER =
    'medium severity and above, active, not yet reviewed (new or notified)';
export const GUARDDUTY_FILTER =
    'medium severity and above (4 or more), not archived, first 50';
export type BucketCheck = 'policy' | 'encryption' | 'versioning' | 'logging';
const order: Record<Severity, number> = {
    critical: 0,
    high: 1,
    medium: 2,
    low: 3,
};

/** Causes a second sign-in can fix without anyone changing anything. */
const RETRY_SIGN_IN: SignInCause[] = [
    'aws-unavailable',
    'signer-unavailable',
    'network',
    'expired',
    'kodus-signer',
];

/** The closed description of a sign-in error: name, cause, detail, stage. Never the message. */
export function describeSignIn(error: unknown) {
    const e = error as { name?: string; message?: string };
    const stage: SignInStage =
        error instanceof SignInStageError ? error.kind : 'aws';
    const status = (error as { $metadata?: { httpStatusCode?: number } })
        ?.$metadata?.httpStatusCode;
    return {
        stage,
        error: untrusted(e?.name || 'Error').slice(0, 80),
        cause: signInCause(
            String(e?.name ?? ''),
            String(e?.message ?? ''),
            stage,
            status,
        ),
        detail: signInDetail(
            String(e?.name ?? ''),
            String(e?.message ?? ''),
            stage,
            status,
        ),
    };
}

/** A sign-in, repeated once when waiting can fix it, or why it failed. */
async function signInAgain<T>(
    signIn: () => Promise<T>,
    signal: AbortSignal,
): Promise<
    | { value: T }
    | {
          failed: NonNullable<AccountReport['signIn']>;
          detail?: SignedWith['detail'];
      }
> {
    let retried = false;
    try {
        try {
            return { value: await signIn() };
        } catch (first) {
            if (
                !RETRY_SIGN_IN.includes(describeSignIn(first).cause) ||
                signal.aborted
            )
                throw first;
            await sleep(2000 + Math.random() * 1000, signal);
            if (signal.aborted) throw first;
            retried = true;
            return { value: await signIn() };
        }
    } catch (error) {
        const s = describeSignIn(error);
        return {
            failed: {
                error: s.error,
                cause: s.cause,
                stage: s.stage === 'aws' ? 'aws' : 'kodus',
                ...(retried ? { retried: true as const } : {}),
            },
            detail: s.detail,
        };
    }
}

/**
 * What a sign-in was made with, at the time it was made: the issuer is the
 * one derived now for this connection, not read from storage.
 */
export function signedWithOf(
    profile: Aws,
    detail?: SignedWith['detail'],
): SignedWith {
    let issuer: string | undefined;
    if (profile.issueAssertion)
        try {
            issuer = issuerFor(profile.id);
        } catch {
            issuer = undefined;
        }
    return {
        ...(issuer && { issuer }),
        roleArn: profile.roleArn,
        region: profile.region,
        ...(detail && { detail }),
        ...(isStackIssuer(profile.stackIssuer) && {
            stackIssuer: profile.stackIssuer,
        }),
    };
}

/** Waits, ending early when the read is cancelled or times out. */
const sleep = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
        const done = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', done);
            resolve();
        };
        const timer = setTimeout(done, ms);
        signal.addEventListener('abort', done);
    });

/**
 * Reads what the connection's modules allow in its account, read-only, and
 * returns findings. A module the cloud refuses is reported as denied, never
 * as clean.
 */
export async function readAccount(
    profile: CloudConnection,
    options: { signal?: AbortSignal; scanId?: string } = {},
): Promise<AccountReport> {
    const enabled = modulesOf(profile);
    const report: AccountReport = {
        checkedAt: new Date().toISOString(),
        modules: {},
        findings: [],
    };
    const timeout = AbortSignal.timeout(90_000);
    const signal = options.signal
        ? AbortSignal.any([timeout, options.signal])
        : timeout;
    // Google Cloud storage is read by the storage comparison; here, governance.
    if (profile.provider === 'gcp' && enabled.includes('governance')) {
        const signIn = await signInAgain(
            () => gcpGovernance(profile, signal, report),
            signal,
        );
        if ('failed' in signIn) report.signIn = signIn.failed;
        report.findings.sort((a, b) => order[a.severity] - order[b.severity]);
        return report;
    }
    if (profile.provider !== 'aws' || !enabled.length) return report;
    report.region = profile.region;
    const sts = new STSClient({ region: profile.region, maxAttempts: 2 });
    const signIn = await signInAgain(
        () => awsCredentials(profile, sts, signal, options.scanId),
        signal,
    );
    if ('failed' in signIn) {
        sts.destroy();
        report.signIn = signIn.failed;
        report.signedWith = signedWithOf(profile, signIn.detail);
        return report;
    }
    const c = signIn.value;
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
        if (enabled.includes('governance'))
            tasks.push(governance(credentials, signal, report));
        if (enabled.includes('instances'))
            tasks.push(instances(profile.region, credentials, signal, report));
        if (enabled.includes('activity'))
            tasks.push(activity(profile.region, credentials, signal, report));
        if (enabled.includes('network'))
            tasks.push(network(profile.region, credentials, signal, report));
        if (enabled.includes('access'))
            tasks.push(
                access(
                    profile.region,
                    profile.roleArn.split(':')[4],
                    credentials,
                    signal,
                    report,
                ),
            );
        // Keys are checked by a scan that finds one; here, only the grant.
        if (enabled.includes('keys'))
            tasks.push(
                keysState(credentials, signal).then((state) => {
                    report.modules.keys = state;
                }),
            );
        await Promise.all(tasks);
        // Kodus read the same setting in every region: one row, not two.
        if (
            report.modules.instances === 'read' &&
            !report.instances?.capped &&
            !report.instances?.notRead.includes(profile.region)
        )
            report.findings = report.findings.filter(
                (f) => f.source !== 'Security Hub' || !HUB_IMDS.test(f.title),
            );
        // The same for what the access read answered in full.
        if (report.modules.access === 'read' && !report.access?.capped) {
            const read = (p: AccessPart) => !report.access?.notRead.includes(p);
            report.findings = report.findings.filter(
                (f) =>
                    f.source !== 'Security Hub' ||
                    !(
                        (read('people') && HUB_USER_MFA.test(f.title)) ||
                        (read('alarms') && HUB_GUARDDUTY.test(f.title))
                    ),
            );
        }
    } catch (error) {
        // Refused is not granted; any other error is a read that failed.
        for (const m of enabled) report.modules[m] ??= moduleFailure(error);
        // Nothing came back: say why by category, never as a refusal.
        if (!enabled.some((m) => report.modules[m] === 'read'))
            report.failure = { cause: failureCause(error) };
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
        let answered = 0;
        const bpa = { read: 0, notRead: 0 };
        const denied = new Set<BucketCheck>();
        const queue = [...names];
        const worker = async () => {
            for (let Bucket = queue.shift(); Bucket; Bucket = queue.shift()) {
                if (signal.aborted) return;
                const { findings, missing, blockRead } = await checkBucket(
                    s3,
                    Bucket,
                    owner,
                    signal,
                );
                report.findings.push(...findings);
                if (blockRead === 'read') bpa.read++;
                else if (blockRead === 'not read' && !signal.aborted)
                    bpa.notRead++;
                if (missing.length < 4) answered++;
                // After the time limit a call fails because it was cut, not
                // refused: such a bucket is neither read in full nor denied.
                if (!missing.length) checked++;
                else if (!signal.aborted)
                    for (const m of missing) denied.add(m);
            }
        };
        await Promise.all(
            Array.from({ length: POSTURE_CONCURRENCY }, () => worker()),
        );
        report.posture = {
            buckets: total,
            checked,
            notRead: names.length - checked,
            leftOut: total - names.length,
            truncated: total > names.length,
            ...(signal.aborted &&
                checked < names.length && { timedOut: true as const }),
            ...(denied.size && { deniedChecks: [...denied] }),
            ...(bpa.read + bpa.notRead > 0 && { publicAccessBlock: bpa }),
        };
        // Some bucket answered in part is still a read: the status says how many.
        report.modules.posture =
            names.length === 0 || answered ? 'read' : 'denied';
    } catch (error) {
        report.modules.posture = moduleFailure(error);
    } finally {
        s3.destroy();
    }
}

/**
 * The bucket's findings, and the settings that did not answer. A setting
 * answered when it was read, or when S3 said it is absent (no policy, no
 * default encryption): that is an answer, not a refusal.
 */
export async function checkBucket(
    s3: S3Client,
    Bucket: string,
    owner: string,
    abortSignal: AbortSignal,
    /**
     * The account-level Block Public Access (S3 Control). Not read here: it
     * needs a client the scan does not carry, so a public policy is never
     * called confirmed.
     */
    accountBlock: 'restricts' | 'open' | 'not read' = 'not read',
): Promise<{
    findings: AccountFinding[];
    missing: BucketCheck[];
    /** Block Public Access of this bucket, read only when its policy is public. */
    blockRead?: 'read' | 'not read';
}> {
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
    // S3 encrypts every object by default, so "no default encryption" is an
    // answer, not a finding. Only a refusal leaves the check missing.
    const encryptionAnswered =
        encryption.ok ||
        failure(encryption) ===
            'ServerSideEncryptionConfigurationNotFoundError';
    const missing: BucketCheck[] = [];
    if (!status.ok && !noPolicy) missing.push('policy');
    if (!encryptionAnswered) missing.push('encryption');
    if (!versioning.ok) missing.push('versioning');
    if (!logging.ok) missing.push('logging');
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
    let blockRead: 'read' | 'not read' | undefined;
    if (status.ok && status.value.PolicyStatus?.IsPublic) {
        // Block Public Access decides whether the policy takes effect. Its
        // own read says restricted, open or not read; ACLs are not read.
        const block = await read(
            s3.send(new GetPublicAccessBlockCommand(input), { abortSignal }),
        );
        // No configuration is an answer: nothing restricts the bucket.
        const none =
            !block.ok &&
            failure(block) === 'NoSuchPublicAccessBlockConfiguration';
        blockRead = block.ok || none ? 'read' : 'not read';
        const bucketBlock: 'restricts' | 'open' | 'not read' = block.ok
            ? block.value.PublicAccessBlockConfiguration?.RestrictPublicBuckets
                ? 'restricts'
                : 'open'
            : none
              ? 'open'
              : 'not read';
        const fix = {
            text: 'Turn on Block Public Access. If the bucket serves a public site, put CloudFront with origin access control in front of it first, or the site goes down.',
            url: consoleUrl('permissions'),
            command: `aws s3api put-public-access-block --bucket ${Bucket} --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true`,
        };
        if (bucketBlock === 'restricts' || accountBlock === 'restricts')
            add(
                'low',
                'Public by policy, blocked by Block Public Access',
                'Its bucket policy grants access to anyone, and Block Public Access restricts it. ACLs were not read.',
                'hygiene',
                {
                    ...fix,
                    text: 'The policy would let anyone in, but Block Public Access stops it. Fix the policy so it does not depend on that setting.',
                },
            );
        else if (bucketBlock === 'open' && accountBlock === 'open')
            add(
                'critical',
                'Bucket is public',
                'Its bucket policy grants access to anyone and Block Public Access does not block it. ACLs were not read.',
                'exposure',
                fix,
            );
        else
            add(
                'high',
                'Public by policy; Block Public Access not read',
                'Its bucket policy grants access to anyone. Deep Scan reads the Block Public Access setting of this bucket, not the account-level one, so it cannot say whether the account blocks it. ACLs were not read.',
                'account',
                fix,
            );
    }
    if (versioning.ok && versioning.value.Status !== 'Enabled')
        add(
            'medium',
            versioning.value.Status === 'Suspended'
                ? 'Versioning is suspended'
                : 'Versioning is off',
            'A deleted or overwritten object cannot be recovered.',
            'hygiene',
            {
                text: 'Turn on versioning, then add a rule that expires old versions so storage does not grow without limit. Run aws s3api get-bucket-lifecycle-configuration first: the second command replaces the whole lifecycle configuration, so merge any rules you already have. Skip buckets that only hold rebuildable data (caches, build artifacts).',
                url: consoleUrl('properties'),
                command: `aws s3api put-bucket-versioning --bucket ${Bucket} --versioning-configuration Status=Enabled`,
                then: `aws s3api put-bucket-lifecycle-configuration --bucket ${Bucket} --lifecycle-configuration '{"Rules":[{"ID":"expire-noncurrent","Status":"Enabled","Filter":{},"NoncurrentVersionExpiration":{"NoncurrentDays":90},"AbortIncompleteMultipartUpload":{"DaysAfterInitiation":7}}]}'`,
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
    return { findings, missing, ...(blockRead && { blockRead }) };
}

/** Bucket settings the screen shows as one line per account. */
const GROUPED_TITLES = new Set([
    'Versioning is off',
    'Versioning is suspended',
    'Access logging is off',
]);
const MAX_GROUP_NAMES = 200;
const GROUP_COPY: Record<string, string> = {
    'Versioning is off': 'without versioning',
    'Versioning is suspended': 'with versioning suspended',
    'Access logging is off': 'without access logging',
};

/**
 * Every module was refused or failed and nothing was found: the account was
 * not read. A module that failed midway keeps what it had found, so an
 * account with findings was read in part.
 */
export function readNothing(
    report: Pick<AccountReport, 'modules' | 'findings'>,
): boolean {
    const states = Object.values(report.modules);
    return (
        states.length > 0 && !states.includes('read') && !report.findings.length
    );
}

/**
 * One setting that is off on several buckets becomes one finding per
 * account: `resource` says how many, `resources` lists them. Per-bucket
 * rows crowd the account's finding cap otherwise. A bucket the code maps
 * to Terraform keeps its own row, with its code link. The first bucket's
 * command is dropped: the screen builds one per bucket from the names.
 */
export function groupBucketFindings(
    findings: AccountFinding[],
): AccountFinding[] {
    const groups = new Map<string, AccountFinding[]>();
    for (const f of findings) {
        if (
            f.source !== 'S3' ||
            f.kind !== 'hygiene' ||
            !GROUPED_TITLES.has(f.title) ||
            f.code ||
            (f as { usedIn?: unknown }).usedIn
        )
            continue;
        const key = [f.title, f.kind, f.severity].join('\0');
        groups.set(key, [...(groups.get(key) ?? []), f]);
    }
    const grouped = new Set([...groups.values()].flat());
    const emitted = new Set<string>();
    const out: AccountFinding[] = [];
    for (const f of findings) {
        const key = [f.title, f.kind, f.severity].join('\0');
        const group = groups.get(key);
        if (!group || group.length < 2 || !grouped.has(f)) {
            out.push(f);
            continue;
        }
        if (emitted.has(key)) continue;
        emitted.add(key);
        const names = group.map((g) => g.resource).sort();
        const { command: _c, then: _t, ...fix } = f.fix ?? {};
        out.push({
            ...f,
            resource: names.length + ' buckets',
            resources: names.slice(0, MAX_GROUP_NAMES),
            detail:
                (f.detail ? f.detail + ' ' : '') +
                names.length +
                ' buckets ' +
                (GROUP_COPY[f.title] ?? '') +
                '.',
            fix,
        });
    }
    return out;
}

async function threats(
    profile: Aws,
    credentials: Credentials,
    abortSignal: AbortSignal,
    report: AccountReport,
) {
    const region = profile.region;
    const hub = new SecurityHubClient({ region, credentials, maxAttempts: 2 });
    // Set when Security Hub failed for a reason that is not "off or refused".
    let hubTransient = false;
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
        // every failed account control out of the first page. Each group is
        // read page by page up to a hard cap; GetFindings only reads.
        const groups = await Promise.all(
            [
                {
                    ...base,
                    ProductName: product('EQUALS'),
                    ComplianceStatus: [
                        { Value: 'FAILED', Comparison: 'EQUALS' as const },
                    ],
                },
                { ...base, ProductName: product('NOT_EQUALS') },
            ].map(async (Filters) => {
                const read = {
                    findings: [] as AwsSecurityFinding[],
                    pages: 0,
                    capped: false,
                    failed: false,
                    transient: false,
                };
                let NextToken: string | undefined;
                try {
                    do {
                        const page = await hub.send(
                            new GetFindingsCommand({
                                Filters,
                                SortCriteria: [
                                    {
                                        Field: 'SeverityNormalized',
                                        SortOrder: 'desc',
                                    },
                                ],
                                MaxResults: MAX_THREATS,
                                NextToken,
                            }),
                            { abortSignal },
                        );
                        read.pages++;
                        read.findings.push(...(page.Findings ?? []));
                        NextToken = page.NextToken || undefined;
                    } while (NextToken && read.pages < MAX_HUB_PAGES);
                    read.capped = !!NextToken;
                } catch (error) {
                    read.failed = true;
                    read.transient = TRANSIENT.test(
                        (error as { name?: string })?.name ?? '',
                    );
                }
                return read;
            }),
        );
        const pages = groups.reduce((n, g) => n + g.pages, 0);
        // Nothing came back from either group: Security Hub is off or refused.
        if (!pages) {
            hubTransient = groups.some((g) => g.transient);
            throw new Error('Security Hub did not answer');
        }
        for (const g of groups)
            for (const f of g.findings) report.findings.push(hubFinding(f));
        const incomplete = groups.some((g) => g.failed);
        report.threats = {
            source: 'Security Hub',
            filter: HUB_FILTER,
            pages,
            ...(groups.some((g) => g.capped) && { capped: true as const }),
            ...(incomplete && { incomplete: 'error' as const }),
        };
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
            report.threats = hubTransient
                ? { source: 'none', incomplete: 'error' }
                : { source: 'none', hub: 'not-available' };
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
        report.threats = {
            source: 'GuardDuty',
            filter: GUARDDUTY_FILTER,
            // A busy or cut Security Hub is not a Security Hub that is off.
            ...(hubTransient
                ? { incomplete: 'error' as const }
                : { hub: 'not-available' as const }),
            ...(FindingIds.length >= 50 && { capped: true as const }),
        };
        report.modules.threats = 'read';
    } catch (error) {
        report.modules.threats = moduleFailure(error);
    } finally {
        gd.destroy();
    }
}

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
              : // A Hub control is a setting the account fails, not proof anyone
                // can reach it: exposure comes only from our own bucket read.
                'account';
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
        detail: (product === 'GuardDuty' && guardDutyType(f.Types)) || product,
        observedAt: f.UpdatedAt,
        kind,
        ...(text || url
            ? { fix: { ...(text ? { text } : {}), ...(url ? { url } : {}) } }
            : {}),
        ...(name ? { package: name } : {}),
        ...(fixedIn && fixedIn !== 'NotAvailable' ? { fixedIn } : {}),
    };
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
            .toWellFormed()
    );
}
