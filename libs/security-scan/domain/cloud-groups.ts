import { adviceText } from './advice-guard';
import { guardDutyCopy } from './guardduty-copy';

/**
 * How a cloud account's findings read on screen: one group per check (the
 * same control title, or the advisories of one package), the order
 * to act on them, and in plain words what each means and the first step.
 *
 * Display only. A group keeps the worst severity its findings carry, never
 * a lower one, and its resource count is a floor whenever the read that
 * found it was cut. The order uses only stored facts: who confirmed the
 * exposure, the severity the provider gave, and how many resources fail.
 * No score is made up.
 *
 * Pure; imports only advice-guard and guardduty-copy: the web bundles all three.
 */

export type CloudSeverity = 'critical' | 'high' | 'medium' | 'low';
export type CloudKind =
    'threat' | 'exposure' | 'account' | 'vulnerability' | 'hygiene';

const SEVERITY_RANK: Record<CloudSeverity, number> = {
    critical: 0,
    high: 1,
    medium: 2,
    low: 3,
};
const KIND_RANK: Record<CloudKind, number> = {
    threat: 0,
    exposure: 1,
    account: 2,
    vulnerability: 3,
    hygiene: 4,
};

/** Sources whose text Kodus wrote itself from its own read of the account. */
const OWN_SOURCES = new Set([
    'S3',
    'IAM',
    'EC2',
    'CloudTrail',
    'AWS',
    'Google Cloud',
]);

/**
 * The advisory and package(s) of a vulnerability title, as Security Hub
 * writes it: "CVE-2026-1 - zlib", "GHSA-x - a, b and 2 more".
 */
export function advisoryOf(
    title: string,
): { id: string; packages: string } | undefined {
    const m = /^([A-Z][A-Z0-9]*-[\w.-]+) - (.+)$/.exec(title.trim());
    return m ? { id: m[1], packages: m[2] } : undefined;
}

/**
 * The package a vulnerability finding is about: the one the scan stored, or,
 * for older findings that kept none, what follows the CVE id in the title.
 * The same reading the marks of a package were keyed by.
 */
export function vulnerabilityPackage(f: {
    title: string;
    package?: string;
}): string | undefined {
    return f.package || /^CVE-\S+ - (.+)$/.exec(f.title.trim())?.[1];
}

/**
 * The check a finding belongs to. A vulnerability with a package groups by
 * it: one upgrade usually fixes every advisory of it, and the row lists them
 * (`advisory` is the id of this finding, when its title has one). A
 * vulnerability with no package, and every other kind, groups by title.
 */
export function cloudGroupKey(
    kind: CloudKind,
    f: { title: string; package?: string },
): { key: string; advisory?: string; package?: string } {
    if (kind === 'vulnerability') {
        const advisory = advisoryOf(f.title);
        const pkg = vulnerabilityPackage(f);
        if (pkg)
            return {
                key: 'vulnerability:' + pkg,
                ...(advisory ? { advisory: advisory.id } : {}),
                package: pkg,
            };
        return { key: 'vulnerability:' + f.title };
    }
    return { key: kind + ':' + f.title };
}

/** The read a module made, as far as a count goes: was every page or bucket read? */
export type CloudCoverage = {
    threats?: { capped?: boolean; incomplete?: string };
    posture?: {
        truncated?: boolean;
        timedOut?: boolean;
        notRead?: number;
        leftOut?: number;
    };
    instances?: { notRead?: string[]; capped?: boolean };
    activity?: { capped?: boolean };
    network?: { notRead?: string[]; capped?: boolean };
    access?: { notRead?: string[]; capped?: boolean };
};

/**
 * Whether a module's counts are a floor: the read stopped at a page cap,
 * broke partway, or left buckets out. Then a count says "at least".
 */
export function countIsFloor(
    module: string | undefined,
    coverage: CloudCoverage = {},
): boolean {
    if (module === 'threats')
        return !!(coverage.threats?.capped || coverage.threats?.incomplete);
    if (module === 'instances')
        return !!(
            coverage.instances?.capped || coverage.instances?.notRead?.length
        );
    if (module === 'activity') return !!coverage.activity?.capped;
    if (module === 'network')
        return !!(
            coverage.network?.capped || coverage.network?.notRead?.length
        );
    if (module === 'access') return !!coverage.access?.capped;
    if (module === 'posture') {
        const p = coverage.posture;
        if (!p) return false;
        return !!(
            p.timedOut ||
            (p.notRead ?? 0) > 0 ||
            (p.leftOut ?? 0) > 0 ||
            (p.notRead === undefined && p.truncated)
        );
    }
    return false;
}

const plural = (n: number, one: string, many = one + 's') =>
    n + ' ' + (n === 1 ? one : many);

/** "3 resources", or "at least 3 resources" when the read was cut. */
export function countText(n: number, floor?: boolean, noun = 'resource') {
    return (floor ? 'at least ' : '') + plural(n, noun);
}

/** What the order of a group stands on. */
export type CloudOrder = {
    /**
     * 0 a possible attack; 1 open to anyone, read by Kodus; 2 control of the
     * whole account; 3 Security Hub flags public access; 4 the rest.
     */
    tier: 0 | 1 | 2 | 3 | 4;
    /** Why it sits where it does, in plain words. */
    reason: string;
};

type OrderInput = {
    kind: CloudKind;
    title: string;
    severity: CloudSeverity;
    /** Who wrote the finding: S3, IAM, Google Cloud (Kodus), Security Hub, GuardDuty. */
    origin?: string;
    count: number;
    floor?: boolean;
};

/**
 * The root user has no MFA at all: Kodus's own read, or the Security Hub
 * control that asks for any MFA. The hardware-key control is not this: a
 * root user with a virtual MFA app fails it.
 */
const ROOT_MFA =
    /^Root user has no MFA$|^MFA should be enabled for the root user$/i;
const ROOT_HARDWARE_MFA = /^Hardware MFA should be enabled for the root user$/i;
const ROOT_KEY =
    /^Root user has an access key$|\broot user access key\b|\broot user\b.*\baccess key/i;
/** A control title that names access from the internet or anyone. */
const PUBLIC_WORDS =
    /\bpublic(?:ly)?\b|\bunrestricted\b|0\.0\.0\.0\/0|::\/0|\banyone\b|\beveryone\b/i;
/**
 * Account or network defaults that guard against public access: one that
 * is off says nothing is public today, so it is not ordered as if it were.
 */
const PUBLIC_GUARDRAIL =
    /\bBlock Public Access settings\b|automatically assign public IP/i;

export function cloudOrder(g: OrderInput): CloudOrder {
    if (g.kind === 'threat')
        return {
            tier: 0,
            reason:
                g.origin && OWN_SOURCES.has(g.origin)
                    ? 'Matches a name known attack tools leave behind. Kodus read it in the account'
                    : 'Looks like an attack: GuardDuty or Security Hub saw this activity',
        };
    if (g.kind === 'exposure')
        return { tier: 1, reason: 'Open to anyone on the internet' };
    if (g.kind !== 'hygiene' && g.kind !== 'vulnerability') {
        if (ROOT_MFA.test(g.title))
            return {
                tier: 2,
                reason: 'Root user without MFA: its password alone controls the whole account',
            };
        if (ROOT_KEY.test(g.title))
            return {
                tier: 2,
                reason: 'Root user access key: no policy can limit it',
            };
        if (PUBLIC_WORDS.test(g.title) && !PUBLIC_GUARDRAIL.test(g.title))
            return {
                tier: 3,
                reason:
                    (g.origin && OWN_SOURCES.has(g.origin)
                        ? 'May be open to anyone'
                        : 'Security Hub reports it may be open to the internet') +
                    '. Kodus did not confirm it',
            };
    }
    const by =
        g.origin && OWN_SOURCES.has(g.origin)
            ? 'Kodus'
            : g.origin === 'GuardDuty'
              ? 'GuardDuty'
              : 'Security Hub';
    return {
        tier: 4,
        reason:
            'Rated ' +
            g.severity +
            ' by ' +
            by +
            (g.count > 1 ? ', on ' + countText(g.count, g.floor) : ''),
    };
}

/**
 * The order to act in: attacks, then what Kodus read as open to anyone,
 * then control of the whole account, then what Security Hub flags as
 * public, then the rest. Within each: severity, then the kind (a setting of
 * the account before a package), then how many resources.
 */
export function compareCloudGroups(
    a: OrderInput & { order?: CloudOrder },
    b: OrderInput & { order?: CloudOrder },
): number {
    const ta = (a.order ?? cloudOrder(a)).tier;
    const tb = (b.order ?? cloudOrder(b)).tier;
    return (
        ta - tb ||
        SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
        KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
        b.count - a.count ||
        a.title.localeCompare(b.title)
    );
}

const isSevere = (f: { severity?: string }) =>
    f.severity === 'critical' || f.severity === 'high';

/**
 * The findings a report keeps when an account has more than it can hold: one
 * of every check, most urgent check first, before a second of any. One package
 * on eighty images would otherwise fill the list and hide a server open to the
 * internet. `severeLeftOut` names the modules with a critical or high finding
 * that was not kept: a count of those is a floor.
 */
export function keepFindings<
    F extends {
        severity: CloudSeverity;
        kind?: CloudKind;
        module: string;
        title: string;
        source?: string;
        package?: string;
    },
>(findings: F[], limit: number): { kept: F[]; severeLeftOut?: string[] } {
    if (findings.length <= limit) return { kept: findings };
    const checks = new Map<string, F[]>();
    for (const f of findings) {
        const { key } = cloudGroupKey(f.kind ?? 'account', f);
        checks.set(key, [...(checks.get(key) ?? []), f]);
    }
    const queue = [...checks.values()]
        .map((group) => {
            group.sort(
                (a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity],
            );
            const [worst] = group;
            return {
                group,
                kind: worst.kind ?? ('account' as const),
                title: worst.title,
                severity: worst.severity,
                origin: worst.source,
                count: group.length,
            };
        })
        .sort(compareCloudGroups)
        .map((c) => c.group);
    const kept: F[] = [];
    for (let turn = 0; kept.length < limit; turn++)
        for (const group of queue)
            if (group[turn] && kept.length < limit) kept.push(group[turn]);
    const held = new Set(kept);
    return {
        kept,
        severeLeftOut: [
            ...new Set(
                findings
                    .filter((f) => isSevere(f) && !held.has(f))
                    .map((f) => f.module),
            ),
        ].sort(),
    };
}

/**
 * Whether the report left out a critical or high finding, of one module when
 * given. A report from before `severeLeftOut` kept the worst first: all it
 * kept being severe, with more found, means some may be missing.
 */
export function severeCut(
    account: {
        total: number;
        findings?: { severity?: string }[];
        severeLeftOut?: string[];
    },
    module?: string,
): boolean {
    if (account.severeLeftOut)
        return module
            ? account.severeLeftOut.includes(module)
            : account.severeLeftOut.length > 0;
    const kept = account.findings ?? [];
    return account.total > kept.length && kept.every(isSevere);
}

/** What a group means and the first thing to do, in plain words. */
export type CloudCopy = { meaning: string; step: string };

type CopyInput = {
    kind: CloudKind;
    title: string;
    origin?: string;
    /** The finding's own detail: Kodus's text for S3, IAM and Google Cloud. */
    detail?: string;
    /** The stored fix text: the provider's for Security Hub. */
    fixText?: string;
    /**
     * A package row: each advisory it holds, worst first. `fixedIn` only when
     * every finding of it names the same version; `noFix` when none names one.
     */
    advisories?: { id: string; fixedIn?: string; noFix?: boolean }[];
    package?: string;
    fixedIn?: string;
    count: number;
    floor?: boolean;
};

type Entry = {
    match: RegExp;
    meaning: (g: CopyInput) => string;
    step: string;
};

const MAY_BE_PUBLIC =
    'Security Hub reports these resources may be reachable from the internet. Kodus did not check what is reachable.';
const CHECK_PUBLIC =
    'Check whether each one must be reachable from outside your account. If it does not, close the access Security Hub names: a security group rule, a resource policy, a public IP or a sharing setting.';

/**
 * Checks Kodus words itself: its own reads, and the Security Hub controls a
 * team meets most. Every step orders nothing that cannot be undone unless a
 * condition stands in front of it (advice-guard.ts).
 */
const CATALOG: Entry[] = [
    // Kodus's own reads.
    {
        match: /^Bucket is public$/,
        meaning: () =>
            'The bucket policy lets anyone on the internet in, and Block Public Access does not stop it.',
        step: 'If the bucket does not serve a public website, turn on Block Public Access. If it does, put CloudFront with origin access control in front of it first, or the site goes down.',
    },
    {
        match: /^Public by policy; Block Public Access not read$/,
        meaning: () =>
            'The bucket policy lets anyone in. Kodus could not read whether the account-level setting blocks it.',
        step: 'Open the bucket’s Permissions tab and check Block Public Access. If it is off and the bucket does not serve a public site, turn it on.',
    },
    {
        match: /^Public by policy, blocked by Block Public Access$/,
        meaning: () =>
            'The bucket policy would let anyone in. Only Block Public Access stops it today.',
        step: 'Check who the bucket policy lets in. If it does not need to be anyone, change it to name only the roles and services that use the bucket.',
    },
    {
        match: /^Versioning is (?:off|suspended)$/,
        meaning: () =>
            'An object deleted or overwritten in these buckets cannot be recovered.',
        step: 'Turn on versioning, then add a lifecycle rule that expires old versions. Skip buckets that only hold data you can rebuild.',
    },
    {
        match: /^Access logging is off$|server access logging/i,
        meaning: () =>
            'Requests to these buckets leave no access log, so after an incident you cannot see who read or changed what.',
        step: 'Send server access logs to a separate log bucket, starting with the buckets that hold sensitive or customer data.',
    },
    {
        match: ROOT_MFA,
        meaning: () =>
            'Anyone with the root password controls the whole account, billing included.',
        step: 'Sign in as the root user and add an MFA device, preferably a hardware key.',
    },
    {
        match: ROOT_HARDWARE_MFA,
        meaning: () =>
            'Security Hub reports the root user does not sign in with a hardware MFA key. A virtual MFA app counts as MFA, but not as a hardware key.',
        step: 'Add a hardware MFA key to the root user, and keep the root user for the few tasks that need it.',
    },
    {
        match: ROOT_KEY,
        meaning: () =>
            'A root access key cannot be limited by any policy: if it leaks, the whole account is lost.',
        step: 'Find what uses the key (its last use is in the root user’s security credentials) and move that to a role. If nothing uses the key after that, delete it.',
    },
    {
        match: /^No password policy$|^Password policy allows short passwords$|password polic/i,
        meaning: () => 'IAM users can set short or easy passwords.',
        step: 'Set an account password policy that requires at least 14 characters, in IAM Account settings.',
    },
    {
        match: /^AdministratorAccess held directly$/,
        meaning: () =>
            'Every member of these users and groups has full control of the account: a leaked password or key of any of them is enough.',
        step: 'Give admin through a role people assume (IAM Identity Center, or a role that requires MFA). If a user or group does not need full control, give it only the permissions its work needs.',
    },
    {
        match: /^Project role granted to everyone$/,
        meaning: () =>
            'Anyone on the internet, or anyone with a Google account, holds this role on the whole project.',
        step: 'Check what relies on the public grant. If nothing must be public, remove the binding; if something must, grant it on that one resource instead.',
    },
    {
        match: /^Firewall opens (?:every port|SSH or RDP) to the internet$/,
        meaning: () =>
            'Every instance this rule targets can be reached from anywhere on those ports.',
        step: 'If nothing outside your network needs these ports, limit the rule’s source ranges to your own addresses, or reach the instances through IAP TCP forwarding.',
    },
    {
        match: /^Service account key older than|^Service account has a downloadable key$/,
        meaning: () =>
            'A key file works from anywhere until someone turns it off, and copies of it end up in repositories and laptops.',
        step: 'Move what uses the key to Workload Identity Federation or an attached service account. If nothing uses the key after that, delete it.',
    },
    {
        match: /^Service account holds a basic role$|^Basic role granted to people$/,
        meaning: () =>
            'Basic roles (Owner, Editor) give broad access to the whole project.',
        step: 'Grant the predefined roles the work needs instead of the basic role; the IAM recommender lists them from actual use.',
    },
    {
        match: /^Instances with a role still accept IMDSv1$|Instance Metadata Service Version 2|\bIMDSv2\b/i,
        meaning: () =>
            'If an app on one of these servers can be tricked into fetching a URL, an attacker can take the server’s credentials and use them from anywhere. Attack agents look for exactly this.',
        step: 'Check the CloudWatch metric MetadataNoToken: it counts software that still needs the old version. When it stays at zero, require IMDSv2 on the server and in the launch template that creates it.',
    },
    {
        match: /^Instances without a role still accept IMDSv1$/,
        meaning: () =>
            'These servers have no role, so there are no credentials to take today. That changes as soon as one gets a role.',
        step: 'Require IMDSv2 when you next update them, and make it the default for new instances in the region.',
    },
    // Security Hub controls, the most frequent first.
    {
        match: /^Remove unused Secrets Manager secrets$/,
        meaning: () =>
            'Secrets Manager reports these secrets have not been read for a long time, but whoever has access can still read them.',
        step: 'Check in CloudTrail whether anything still reads each secret. If nothing does, delete it.',
    },
    {
        match: /^Secrets Manager secrets should (?:have automatic rotation enabled|be rotated)/,
        meaning: () =>
            'These secrets keep the same value until someone changes it by hand, so a leaked value keeps working.',
        step: 'Check which apps read each secret. If they fetch it at run time, turn on automatic rotation in Secrets Manager.',
    },
    {
        match: /^ECR .*lifecycle polic/i,
        meaning: () =>
            'Old images pile up in these repositories, and old images keep old vulnerabilities.',
        step: 'If no deployment pulls old images, add a lifecycle policy that expires untagged images.',
    },
    {
        match: /^ECR .*tag immutability/i,
        meaning: () =>
            'An image tag can be overwritten, so the same tag can deploy different code.',
        step: 'If your pipeline never pushes the same tag twice (such as latest), turn on tag immutability.',
    },
    {
        match: /should require requests to use TLS|SSL|encrypted (?:health check|transport)|secure protocols|use HTTPS|encrypt data in transit/i,
        meaning: () =>
            'Traffic to or between these resources can travel without encryption.',
        step: 'Switch the listener, target group or bucket policy to HTTPS or TLS only, then check the service still answers.',
    },
    {
        match: /non-root users|non-administrator users/i,
        meaning: () =>
            'These containers run as an administrator, so a flaw in the app gives full control of the container.',
        step: 'Set a non-root user in the task definition, then deploy and check the service still starts.',
    },
    {
        match: /read-only access to root filesystems/i,
        meaning: () =>
            'These containers can write to their root filesystem, so an attacker who gets in can change files inside them.',
        step: 'Set readonlyRootFilesystem to true in the task definition, mount a volume for the paths the app writes to, then check the service still starts.',
    },
    {
        match: /encrypted at[- ]rest|should be encrypted|encryption at rest/i,
        meaning: () =>
            'Data on these resources is stored without encryption at rest.',
        step: 'Turn on encryption by default for new resources of this type, and move the existing data to encrypted copies when you next replace them.',
    },
    {
        match: /termination protection/i,
        meaning: () =>
            'These stacks can be torn down in one action, taking their resources with them.',
        step: 'Turn on termination protection for the stacks that hold production resources.',
    },
    {
        match: /deletion protection/i,
        meaning: () =>
            'These resources can be torn down in one action, with no confirmation.',
        step: 'Turn on deletion protection for the ones that serve production.',
    },
    {
        match: /CloudFormation stacks should have associated service roles/i,
        meaning: () =>
            'These stacks deploy with the permissions of whoever runs them.',
        step: 'Give each stack a service role with the permissions its resources need.',
    },
    {
        match: /^Lambda functions should use supported runtimes$/i,
        meaning: () =>
            'These functions run on a runtime AWS no longer patches.',
        step: 'Move each function to a supported runtime version, test it, and redeploy.',
    },
    {
        match: /^Platform End Of Life$/i,
        meaning: () =>
            'The operating system or runtime in these images, functions or hosts no longer gets security fixes.',
        step: 'Move them to a supported version of the base image or platform, then rebuild and redeploy.',
    },
    {
        match: /\bBlock Public Access settings\b/i,
        meaning: () =>
            'An account-wide guard against public sharing or internet access is off. It does not say anything is public today.',
        step: 'Check whether anything in the account must be shared publicly or reached from the internet directly. If nothing must, turn on the Block Public Access setting the control names.',
    },
    {
        match: /automatically assign public IP/i,
        meaning: () =>
            'New instances started in these subnets get a public IP address by default.',
        step: 'If these subnets are meant to be private, turn off automatic public IP assignment on them.',
    },
    {
        match: /^Lambda function policies should prohibit public access$/i,
        meaning: () =>
            'Security Hub reports these functions’ resource policies let callers outside your account invoke them.',
        step: 'Read each function’s resource-based policy. If no outside caller needs it, limit it to your account with the aws:SourceAccount condition.',
    },
    {
        match: /^Security groups should only allow unrestricted incoming traffic/i,
        meaning: () =>
            'A security group accepts traffic from anywhere (0.0.0.0/0) on ports Security Hub does not consider safe.',
        step: 'Check which of those ports must be open to the internet. If a port does not need to be, limit its source to your own addresses.',
    },
    {
        match: /multiple Availability Zones|Multi-AZ/i,
        meaning: () =>
            'These databases run in one Availability Zone, so an outage there stops them.',
        step: 'Turn on Multi-AZ for the production databases. It adds cost.',
    },
    {
        match: /access keys should be rotated/i,
        meaning: () =>
            'These IAM access keys are older than 90 days, and a leaked key works from anywhere.',
        step: 'Find what uses each key (IAM shows its last use). If it can sign in with a role, move it there; if it cannot, switch it to a new key.',
    },
    {
        match: PUBLIC_WORDS,
        meaning: () => MAY_BE_PUBLIC,
        step: CHECK_PUBLIC,
    },
];

/** Every step the catalog can give, for the copy guard's tests. */
export const cloudCatalogSteps = (): string[] => [
    ...CATALOG.map((e) => e.step),
];

/** How many advisory ids a package row names in a sentence; the rest are counted. */
const ADVISORIES_NAMED = 8;

/** The generic step for a Security Hub control Kodus has no words of its own for. */
const HUB_STEP =
    'Open one affected resource in Security Hub and read AWS’s recommendation below. Try it on that resource first, check the service still works, then do the rest.';

const cap = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

const sentence = (text: string) => {
    const t = text.trim();
    return /[.!?]$/.test(t) ? t : t + '.';
};

/**
 * One plain sentence on what a group means and one first step. The step
 * goes through advice-guard: a destructive order with no condition never
 * reaches the screen.
 */
export function cloudGroupCopy(g: CopyInput): CloudCopy {
    const guard = (text: string) =>
        adviceText({
            text,
            unchecked: 'whether this step is needed for these resources',
            check: 'each resource listed below, in the provider’s console',
        });
    if (g.kind === 'vulnerability' && g.advisories?.length) {
        const pkg = g.package ?? 'the package';
        const named = (ids: string[]) =>
            ids.slice(0, ADVISORIES_NAMED).join(', ') +
            (ids.length > ADVISORIES_NAMED
                ? ` and ${ids.length - ADVISORIES_NAMED} more`
                : '');
        const n = g.advisories.length;
        const unfixed = g.advisories
            .filter((a) => a.noFix ?? !a.fixedIn)
            .map((a) => a.id);
        const only = n === 1 ? g.advisories[0] : undefined;
        const step = only?.fixedIn
            ? `Upgrade ${pkg} to ${only.fixedIn} or later in the images or hosts listed, then rebuild and redeploy.`
            : unfixed.length === n
              ? `Security Hub reports no fixed version of ${pkg} for ${n === 1 ? 'this advisory' : 'these advisories'}. Kodus did not check whether the affected code is used. If it is, replace the package or move to a base image without it.`
              : `Upgrade ${pkg} to a version that fixes these, in the images or hosts listed, then rebuild and redeploy. Kodus did not check which version each one runs.` +
                (unfixed.length
                    ? ` Security Hub reports no fixed version for ${named(unfixed)}.`
                    : '');
        return {
            meaning: `${pkg}: ${plural(n, 'known vulnerability', 'known vulnerabilities')} (${named(g.advisories.map((a) => a.id))}), found on ${countText(g.count, g.floor)}.`,
            step: guard(step),
        };
    }
    if (g.kind === 'threat' && g.origin && OWN_SOURCES.has(g.origin))
        return {
            meaning: sentence(g.detail || g.title),
            step: guard(
                g.fixText ||
                    'Check whether your team created it. If not, deactivate its access.',
            ),
        };
    const known = g.kind === 'threat' ? guardDutyCopy(g.detail) : undefined;
    if (known)
        return {
            meaning: `${known.meaning} (GuardDuty: ${g.detail})`,
            step: guard(known.step),
        };
    if (g.kind === 'threat')
        return {
            meaning:
                'GuardDuty saw activity that looks like an attack' +
                (g.detail ? ' (' + g.detail + ')' : '') +
                '.',
            step: guard(
                'Check whether the activity is expected. If it is not, isolate the resource and rotate the credentials it used.',
            ),
        };
    const own = !!g.origin && OWN_SOURCES.has(g.origin);
    // The public-words entry speaks for Security Hub, never for Kodus's read.
    const entry = CATALOG.find(
        (e) => e.match.test(g.title) && !(own && e.match === PUBLIC_WORDS),
    );
    if (entry) return { meaning: entry.meaning(g), step: guard(entry.step) };
    if (own)
        return {
            meaning: sentence(g.detail || g.title),
            step: guard(
                g.fixText ||
                    'Open each resource listed below in the console and check the setting.',
            ),
        };
    if (g.kind === 'vulnerability')
        return {
            meaning: `Security Hub reports a known vulnerability on ${countText(g.count, g.floor)}.`,
            step: guard(
                g.package && g.fixedIn
                    ? `Upgrade ${g.package} to ${g.fixedIn} or later, then rebuild and redeploy.`
                    : 'Rebuild the image or function on a current base image and redeploy, then check whether Security Hub still reports it.',
            ),
        };
    // The control's title is shown beside this: it is AWS's wording and may
    // name a step, so the sentence never repeats it.
    return {
        meaning: `${cap(countText(g.count, g.floor))} ${g.count === 1 && !g.floor ? 'fails' : 'fail'} this Security Hub control. AWS’s own recommendation is below.`,
        step: guard(HUB_STEP),
    };
}
