import {
    CloudTrailClient,
    DescribeTrailsCommand,
    GetTrailStatusCommand,
} from '@aws-sdk/client-cloudtrail';
import {
    GetDetectorCommand,
    GuardDutyClient,
    ListDetectorsCommand,
} from '@aws-sdk/client-guardduty';
import {
    GetAccessKeyLastUsedCommand,
    GetLoginProfileCommand,
    IAMClient,
    ListAccessKeysCommand,
    ListMFADevicesCommand,
    ListRolesCommand,
    ListUsersCommand,
} from '@aws-sdk/client-iam';
import { observedAdvice } from '../domain/advice-guard';
import { moduleFailure, notGranted } from '../domain/cloud-sign-in';
import { outsideTrust, type OutsideTrust } from '../domain/role-trust';
import type { AccountFinding, AccountReport } from './cloud-account';

type Credentials = {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
};
export type AccessPart = 'roles' | 'people' | 'alarms';

const GLOBAL = 'us-east-1';
const CONSOLE = 'https://us-east-1.console.aws.amazon.com/iam/home';
export const MAX_ROLE_PAGES = 20;
/** Users checked per scan: each takes a few calls, and IAM limits their rate. */
export const MAX_USERS = 300;
const USERS_AT_ONCE = 5;
const MAX_NAMES = 200;
const DAY = 86_400_000;
export const STALE_DAYS = 90;
/** The Security Hub controls that report the same settings. */
export const HUB_USER_MFA =
    /^MFA should be enabled for all IAM users that have a console password$/i;
export const HUB_GUARDDUTY = /^GuardDuty should be enabled$/i;

type Text = {
    kind?: AccountFinding['kind'];
    severity: AccountFinding['severity'];
    title: string;
    detail: string;
    fix: string;
};
const TRUST: Record<OutsideTrust, Text> = {
    'anyone': {
        kind: 'exposure',
        severity: 'critical',
        title: 'Roles that anyone with an AWS account can use',
        detail: 'The trust policy lets every AWS account in and asks for nothing else.',
        fix: 'Name the accounts that need each role in its trust policy. If nobody outside uses a role, let only your own account in.',
    },
    'github-any': {
        kind: 'exposure',
        severity: 'critical',
        title: 'Roles that any GitHub repository can use',
        detail: 'The trust policy accepts GitHub Actions without naming your repository, so a workflow in anyone’s repository can take the role.',
        fix: 'In the trust policy, require token.actions.githubusercontent.com:sub to match your own repository, such as repo:your-org/your-repo:*. Then run the deploy once to check it still works.',
    },
    'anyone-conditioned': {
        severity: 'medium',
        title: 'Roles that trust every AWS account behind one condition',
        detail: 'Only a condition in the trust policy stands between these roles and every AWS account. Kodus did not judge whether it is enough.',
        fix: 'Name the accounts that need each role in its trust policy, and keep the condition as a second check.',
    },
    'github-owner': {
        severity: 'low',
        title: 'Roles that every repository of a GitHub organization can use',
        detail: 'Anyone who can run a workflow in any repository of that organization can take the role.',
        fix: 'If only some repositories deploy with it, name them in the trust policy.',
    },
    'other-account': {
        severity: 'medium',
        title: 'Other AWS accounts can use roles here, with no extra check',
        detail: 'The trust policy names another account and asks for nothing else. It may be another account of yours or a vendor: Kodus cannot tell.',
        fix: 'Check that you know each account. For a vendor, also require the external ID it gives you. If you do not know an account, treat it as an incident.',
    },
    'other-account-conditioned': {
        severity: 'low',
        title: 'Other AWS accounts can use roles here',
        detail: 'The trust policy names another account and asks for a condition, such as an external ID. It is listed so you can confirm you still work with each one.',
        fix: 'If you no longer work with an account, take it out of the trust policy.',
    },
};
const NO_MFA: Text = {
    severity: 'high',
    title: 'People sign in with only a password',
    detail: 'These IAM users have a console password and no second factor: a stolen password is enough to get in. CIS AWS 1.10.',
    fix: 'Ask each person to add an MFA device to their user, administrators first. Moving people to IAM Identity Center covers everyone at once.',
};
const STALE_KEY: Text = {
    severity: 'medium',
    title: `Access keys nobody used in ${STALE_DAYS} days still work`,
    detail: 'A key works from anywhere until someone turns it off, and nobody notices when a forgotten one leaks.',
    fix: 'If nobody knows what a key is for, deactivate it and wait a few days: that can be undone. If nothing breaks, delete it.',
};
const NO_TRAIL: Text = {
    severity: 'medium',
    title: 'No permanent record of what happens in the account',
    detail: 'No CloudTrail trail is recording in this region. AWS still shows the last 90 days, but nothing older, and nobody is told when a trail stops.',
    fix: 'Create a trail for all regions. AWS does not charge for the first copy of management events; the storage in S3 is billed.',
};
const NO_DETECTION: Text = {
    severity: 'low',
    title: 'Attack detection (GuardDuty) is off in this region',
    detail: 'AWS is not watching this region for signs of an attack, such as stolen credentials in use.',
    fix: 'Decide whether you want GuardDuty: AWS charges for it after a free trial, by the volume it reads.',
};

/**
 * Who else can get in, and whether anyone would notice: roles that trust
 * someone outside the account, people without a second factor, forgotten
 * keys, and whether the account records what happens and looks for attacks.
 * Lists and settings only. Each part stands alone: one that does not answer
 * is named in the report, never taken as clean.
 */
export async function access(
    region: string,
    account: string,
    credentials: Credentials,
    abortSignal: AbortSignal,
    report: AccountReport,
    now = Date.now(),
) {
    const config = { credentials, maxAttempts: 4 };
    const iam = new IAMClient({ region: GLOBAL, ...config });
    const trail = new CloudTrailClient({ region, ...config });
    const guard = new GuardDutyClient({ region, ...config });
    const send = { abortSignal };
    const notRead: AccessPart[] = [];
    let capped = false;
    let refused: unknown;
    const row = (
        text: Text,
        names: string[],
        noun: string,
        source: AccountFinding['source'] = 'IAM',
        url = CONSOLE,
    ) => {
        if (!names.length) return;
        names.sort();
        report.findings.push({
            module: 'access',
            source,
            kind: text.kind ?? 'account',
            severity: text.severity,
            title: text.title,
            resource:
                names.length === 1
                    ? names[0]
                    : `${capped ? 'at least ' : ''}${names.length} ${noun}`,
            ...(names.length > 1
                ? { resources: names.slice(0, MAX_NAMES) }
                : {}),
            detail: text.detail,
            fix: { text: observedAdvice(text.fix), url },
        });
    };

    const roles = async () => {
        const by = new Map<OutsideTrust, string[]>();
        let Marker: string | undefined;
        let n = 0;
        do {
            const page = await iam.send(
                new ListRolesCommand({ Marker, MaxItems: 1000 }),
                send,
            );
            for (const role of page.Roles ?? []) {
                if (/^\/aws-(?:service-role|reserved)\//.test(role.Path ?? ''))
                    continue;
                for (const trust of outsideTrust(
                    role.AssumeRolePolicyDocument ?? '%7B%7D',
                    account,
                ))
                    by.set(trust, [
                        ...(by.get(trust) ?? []),
                        'role/' + role.RoleName,
                    ]);
            }
            Marker = page.IsTruncated ? page.Marker : undefined;
        } while (Marker && ++n < MAX_ROLE_PAGES);
        if (Marker) capped = true;
        for (const [trust, text] of Object.entries(TRUST))
            row(
                text,
                by.get(trust as OutsideTrust) ?? [],
                'roles',
                'IAM',
                CONSOLE + '#/roles',
            );
    };

    const people = async () => {
        const users: string[] = [];
        let Marker: string | undefined;
        do {
            const page = await iam.send(
                new ListUsersCommand({ Marker, MaxItems: 1000 }),
                send,
            );
            users.push(...(page.Users ?? []).flatMap((u) => u.UserName ?? []));
            Marker = page.IsTruncated ? page.Marker : undefined;
        } while (Marker && users.length <= MAX_USERS);
        if (Marker || users.length > MAX_USERS) capped = true;
        const queue = users.slice(0, MAX_USERS);
        const noMfa: string[] = [];
        const stale: string[] = [];
        const check = async (UserName: string) => {
            const password = await iam
                .send(new GetLoginProfileCommand({ UserName }), send)
                .then(
                    () => true,
                    (error: { name?: string }) => {
                        if (error?.name === 'NoSuchEntityException')
                            return false;
                        throw error;
                    },
                );
            if (password) {
                const { MFADevices = [] } = await iam.send(
                    new ListMFADevicesCommand({ UserName }),
                    send,
                );
                if (!MFADevices.length) noMfa.push('user/' + UserName);
            }
            const { AccessKeyMetadata = [] } = await iam.send(
                new ListAccessKeysCommand({ UserName }),
                send,
            );
            for (const key of AccessKeyMetadata) {
                const old = (d?: Date) =>
                    !!d && now - d.getTime() > STALE_DAYS * DAY;
                if (key.Status !== 'Active' || !old(key.CreateDate)) continue;
                const { AccessKeyLastUsed } = await iam.send(
                    new GetAccessKeyLastUsedCommand({
                        AccessKeyId: key.AccessKeyId,
                    }),
                    send,
                );
                const used = AccessKeyLastUsed?.LastUsedDate;
                if (!used || old(used))
                    // The user, never the key's id.
                    stale.push('user/' + UserName);
            }
        };
        await Promise.all(
            Array.from({ length: USERS_AT_ONCE }, async () => {
                for (let u = queue.shift(); u; u = queue.shift())
                    await check(u);
            }),
        );
        row(NO_MFA, noMfa, 'users', 'IAM', CONSOLE + '#/users');
        row(
            STALE_KEY,
            [...new Set(stale)],
            'users',
            'IAM',
            CONSOLE + '#/users',
        );
    };

    const alarms = async () => {
        const { trailList = [] } = await trail.send(
            new DescribeTrailsCommand({}),
            send,
        );
        const logging = await Promise.all(
            trailList.map((t) =>
                trail
                    .send(new GetTrailStatusCommand({ Name: t.TrailARN }), send)
                    .then((s) => !!s.IsLogging),
            ),
        );
        const { DetectorIds = [] } = await guard.send(
            new ListDetectorsCommand({}),
            send,
        );
        const on = await Promise.all(
            DetectorIds.map((DetectorId) =>
                guard
                    .send(new GetDetectorCommand({ DetectorId }), send)
                    .then((d) => d.Status === 'ENABLED'),
            ),
        );
        if (!logging.some(Boolean))
            row(
                NO_TRAIL,
                [region],
                'regions',
                'CloudTrail',
                `https://${region}.console.aws.amazon.com/cloudtrailv2/home?region=${region}#/trails`,
            );
        if (!on.some(Boolean))
            row(
                NO_DETECTION,
                [region],
                'regions',
                'AWS',
                `https://${region}.console.aws.amazon.com/guardduty/home?region=${region}`,
            );
    };

    try {
        const parts = Object.entries({ roles, people, alarms }) as [
            AccessPart,
            () => Promise<void>,
        ][];
        await Promise.all(
            parts.map(([name, read]) =>
                read().catch((error) => {
                    refused ??= error;
                    notRead.push(name);
                }),
            ),
        );
        if (notRead.length === parts.length) throw refused;
        report.access = {
            region,
            notRead: notRead.sort(),
            ...(capped ? { capped: true as const } : {}),
        };
        report.modules.access = 'read';
    } catch (error) {
        report.modules.access = moduleFailure(error);
    } finally {
        iam.destroy();
        trail.destroy();
        guard.destroy();
    }
}

/** Whether the role holds the grant: one call of each part. */
export async function accessGranted(
    region: string,
    credentials: Credentials,
    abortSignal: AbortSignal,
) {
    const config = { credentials, maxAttempts: 2 };
    const iam = new IAMClient({ region: GLOBAL, ...config });
    const trail = new CloudTrailClient({ region, ...config });
    const guard = new GuardDutyClient({ region, ...config });
    const send = { abortSignal };
    try {
        await Promise.all([
            iam.send(new ListRolesCommand({ MaxItems: 1 }), send),
            iam.send(new ListUsersCommand({ MaxItems: 1 }), send),
            trail.send(new DescribeTrailsCommand({}), send),
            guard.send(new ListDetectorsCommand({ MaxResults: 1 }), send),
        ]);
        return true;
    } catch (error) {
        return notGranted(error);
    } finally {
        iam.destroy();
        trail.destroy();
        guard.destroy();
    }
}
