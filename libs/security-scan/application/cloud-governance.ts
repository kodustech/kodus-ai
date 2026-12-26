import { observedAdvice } from '../domain/advice-guard';
import {
    IAMClient,
    GetAccountSummaryCommand,
    GetAccountPasswordPolicyCommand,
    ListEntitiesForPolicyCommand,
} from '@aws-sdk/client-iam';
import type { AccountFinding, AccountReport } from './cloud-account';
import { moduleFailure, notGranted } from '../domain/cloud-sign-in';

type Credentials = {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
};

const ADMIN_POLICY = 'arn:aws:iam::aws:policy/AdministratorAccess';
/** CIS AWS Foundations v3.0.0 asks for at least 14 characters (1.8). */
const MIN_PASSWORD_LENGTH = 14;
/** Users and groups listed per finding; the count says how many more. */
const MAX_HOLDERS = 50;
const IAM_CONSOLE = 'https://us-east-1.console.aws.amazon.com/iam/home';

/**
 * The account's own controls, read-only: the root user (MFA, access keys),
 * the password policy, and the users and groups that hold
 * AdministratorAccess directly. Roles are left out: an admin role people
 * assume through single sign-on is the recommended setup, not a finding.
 * A call the cloud refuses marks the module denied, never clean.
 */
type PasswordPolicy = {
    MinimumPasswordLength?: number;
    RequireSymbols?: boolean;
    RequireNumbers?: boolean;
    RequireUppercaseCharacters?: boolean;
    RequireLowercaseCharacters?: boolean;
    AllowUsersToChangePassword?: boolean;
    MaxPasswordAge?: number;
    HardExpiry?: boolean;
};

/**
 * UpdateAccountPasswordPolicy resets every option left out to its default, so
 * with a policy in place the command carries every current setting. Only
 * numbers and booleans read from IAM are written into it.
 */
export function passwordPolicyCommand(
    policy: PasswordPolicy | null | undefined,
) {
    const base = `aws iam update-account-password-policy --minimum-password-length ${MIN_PASSWORD_LENGTH} --password-reuse-prevention 24`;
    if (!policy) return base;
    const flag = (name: string, value?: boolean) =>
        value === undefined ? '' : ` --${value ? '' : 'no-'}${name}`;
    const age =
        typeof policy.MaxPasswordAge === 'number' && policy.MaxPasswordAge > 0
            ? ` --max-password-age ${Math.trunc(policy.MaxPasswordAge)}`
            : '';
    return (
        base +
        flag('require-symbols', !!policy.RequireSymbols) +
        flag('require-numbers', !!policy.RequireNumbers) +
        flag(
            'require-uppercase-characters',
            !!policy.RequireUppercaseCharacters,
        ) +
        flag(
            'require-lowercase-characters',
            !!policy.RequireLowercaseCharacters,
        ) +
        flag(
            'allow-users-to-change-password',
            !!policy.AllowUsersToChangePassword,
        ) +
        age +
        flag('hard-expiry', !!policy.HardExpiry)
    );
}

function passwordPolicyText(policy: PasswordPolicy | null | undefined) {
    const alt =
        ' Or in the console: IAM, Account settings, Edit password policy.';
    return policy
        ? `Require at least ${MIN_PASSWORD_LENGTH} characters and block reuse of the last 24 passwords. This command sets every option, because AWS resets any option you leave out. Run aws iam get-account-password-policy first and check the values below still match. Users who sign in through single sign-on are not affected.${alt}`
        : `No policy exists, so AWS defaults apply. Run aws iam get-account-password-policy first to confirm; the command below sets length and reuse only.${alt}`;
}

export async function governance(
    credentials: Credentials,
    abortSignal: AbortSignal,
    report: AccountReport,
) {
    const iam = new IAMClient({
        region: 'us-east-1',
        credentials,
        maxAttempts: 2,
    });
    const findings: AccountFinding[] = [];
    const add = (f: Omit<AccountFinding, 'module' | 'source' | 'kind'>) =>
        findings.push({
            module: 'governance',
            source: 'IAM',
            kind: 'account',
            ...f,
        });
    try {
        const { SummaryMap = {} } = await iam.send(
            new GetAccountSummaryCommand({}),
            { abortSignal },
        );
        // AWS does not document AccountPasswordPresent, so it never hides
        // the finding: it only adds the case where it may not apply.
        if (SummaryMap.AccountMFAEnabled === 0)
            add({
                severity: 'critical',
                title: 'Root user has no MFA',
                resource: 'root',
                detail:
                    'Anyone with the root password controls the whole account, billing included. CIS AWS 1.5.' +
                    (SummaryMap.AccountPasswordPresent === 0
                        ? ' The account reports no root password: if your organization removed its root credentials (centralized root access), mark this as not acted on.'
                        : ''),
                fix: {
                    text: 'Sign in as root and add an MFA device, preferably a hardware key. Then keep the root user for the few tasks that need it.',
                    url: IAM_CONSOLE + '#/security_credentials',
                },
            });
        if (SummaryMap.AccountAccessKeysPresent === 1)
            add({
                severity: 'critical',
                title: 'Root user has an access key',
                resource: 'root',
                detail: 'A root access key cannot be limited by any policy: if it leaks, the account is lost. CIS AWS 1.4.',
                fix: {
                    text: observedAdvice(
                        'Find what uses the key (its last use is in the root user’s security credentials), move that to a role or a user with only the permissions it needs, then delete the root key.',
                    ),
                    url: IAM_CONSOLE + '#/security_credentials',
                },
            });

        const policy = await iam
            .send(new GetAccountPasswordPolicyCommand({}), { abortSignal })
            .then(
                (r) => r.PasswordPolicy,
                (error: { name?: string }) => {
                    if (error?.name === 'NoSuchEntityException') return null;
                    throw error;
                },
            );
        if (
            policy === null ||
            (policy?.MinimumPasswordLength ?? 0) < MIN_PASSWORD_LENGTH
        )
            add({
                severity: 'medium',
                title:
                    policy === null
                        ? 'No password policy'
                        : 'Password policy allows short passwords',
                resource: 'account',
                detail:
                    (policy === null
                        ? 'IAM users can set any password AWS accepts by default.'
                        : `IAM user passwords may have ${policy?.MinimumPasswordLength ?? 0} characters.`) +
                    ' CIS AWS 1.8.',
                fix: {
                    text: passwordPolicyText(policy),
                    url: IAM_CONSOLE + '#/account_settings',
                    command: passwordPolicyCommand(policy),
                },
            });

        const holders: string[] = [];
        let total = 0;
        let Marker: string | undefined;
        do {
            const page = await iam.send(
                new ListEntitiesForPolicyCommand({
                    PolicyArn: ADMIN_POLICY,
                    Marker,
                }),
                { abortSignal },
            );
            const names = [
                ...(page.PolicyUsers ?? []).map((u) => 'user/' + u.UserName),
                ...(page.PolicyGroups ?? []).map((g) => 'group/' + g.GroupName),
            ];
            total += names.length;
            holders.push(...names.slice(0, MAX_HOLDERS - holders.length));
            Marker = page.IsTruncated ? page.Marker : undefined;
        } while (Marker && total < 1000);
        for (const holder of holders)
            add({
                severity: 'high',
                title: 'AdministratorAccess held directly',
                resource: holder,
                detail:
                    'A standing user or group grant: a leaked password or key of any member has full control.' +
                    (total > holders.length
                        ? ` ${total} users and groups hold it; the first ${holders.length} are listed.`
                        : ''),
                fix: {
                    text: 'Give admin through a role people assume (IAM Identity Center or a role with MFA), and keep users and groups on the permissions their work needs.',
                    url:
                        IAM_CONSOLE +
                        '#/policies/details/' +
                        encodeURIComponent(ADMIN_POLICY) +
                        '?section=entities_attached',
                },
            });
        report.modules.governance = 'read';
    } catch (error) {
        report.modules.governance = moduleFailure(error);
    } finally {
        // What the calls before a refused one found still holds.
        report.findings.push(...findings);
        iam.destroy();
    }
}

/** Whether the role holds the Governance grant: the one call every check needs. */
export async function governanceGranted(
    credentials: Credentials,
    abortSignal: AbortSignal,
) {
    const iam = new IAMClient({
        region: 'us-east-1',
        credentials,
        maxAttempts: 2,
    });
    try {
        await iam.send(new GetAccountSummaryCommand({}), { abortSignal });
        return true;
    } catch (error) {
        return notGranted(error);
    } finally {
        iam.destroy();
    }
}
