import { observedAdvice } from '../domain/advice-guard';
import type { CloudConnection } from '../domain/cloud-connection';
import type { AccountFinding, AccountReport } from './cloud-account';
import { federate } from './cloud-read';

type Gcp = Extract<CloudConnection, { provider: 'gcp' }>;
const SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const BASIC_ROLES = new Set(['roles/owner', 'roles/editor']);
const EVERYONE = new Set(['allUsers', 'allAuthenticatedUsers']);
const ADMIN_PORTS = ['22', '3389'];
/** Service accounts whose keys are listed at the same time. */
const KEY_READS = 10;
const MAX_PAGES = 20;
const KEY_MAX_AGE_DAYS = 90;
const CONSOLE = 'https://console.cloud.google.com';

class Refused extends Error {}
class ServiceOff extends Error {}
type UserKey = { name?: string; validAfterTime?: string };

const policyUrl = (p: Gcp) =>
    'https://cloudresourcemanager.googleapis.com/v3/projects/' +
    p.projectNumber +
    ':getIamPolicy';
const accountsUrl = (project: string, pageSize: number) =>
    'https://iam.googleapis.com/v1/projects/' +
    project +
    '/serviceAccounts?pageSize=' +
    pageSize;
const keysUrl = (project: string, email: string) =>
    'https://iam.googleapis.com/v1/projects/' +
    project +
    '/serviceAccounts/' +
    encodeURIComponent(email) +
    '/keys?keyTypes=USER_MANAGED';
const firewallsUrl = (project: string, maxResults: number) =>
    'https://compute.googleapis.com/compute/v1/projects/' +
    project +
    '/global/firewalls?maxResults=' +
    maxResults;

/** One read with the connection's token; a refusal and an API that is off are told apart. */
function caller(token: string, signal: AbortSignal) {
    return async <T>(url: string, init?: RequestInit) => {
        const response = await fetch(url, {
            ...init,
            signal,
            redirect: 'error',
            headers: {
                Authorization: 'Bearer ' + token,
                ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
            },
        });
        if (!response.ok) {
            const body = (await response.json().catch(() => ({}))) as {
                error?: { details?: { reason?: string }[] };
            };
            const disabled = body.error?.details?.some(
                (d) => d?.reason === 'SERVICE_DISABLED',
            );
            if (disabled) throw new ServiceOff();
            // Too many requests or Google's own error: not a missing grant.
            if (response.status === 429 || response.status >= 500)
                throw new Error('Google Cloud answered ' + response.status);
            throw new Refused();
        }
        return (await response.json()) as T;
    };
}

/**
 * The project's own controls, read-only, with the connection's federated
 * identity: IAM policy bindings to everyone or with basic roles, user-managed
 * service account keys (their age, never the key), and firewall rules that
 * open admin ports or every port to the internet. A refused call marks the
 * module denied and drops what was half read: never clean.
 */
export async function gcpGovernance(
    profile: Gcp,
    signal: AbortSignal,
    report: AccountReport,
) {
    const project = profile.projectId ?? profile.projectNumber;
    // A refused sign-in is the caller's to tell: no module was asked.
    const token = await federate(profile, signal, SCOPE);
    const findings: AccountFinding[] = [];
    const add = (f: Omit<AccountFinding, 'module' | 'source'>) =>
        findings.push({ module: 'governance', source: 'Google Cloud', ...f });
    try {
        const call = caller(token, signal);
        const pages = async <T>(url: string, field: string): Promise<T[]> => {
            const all: T[] = [];
            let token: string | undefined;
            let n = 0;
            do {
                const page = await call<Record<string, unknown>>(
                    url +
                        (token
                            ? (url.includes('?') ? '&' : '?') +
                              'pageToken=' +
                              encodeURIComponent(token)
                            : ''),
                );
                all.push(...((page[field] as T[]) ?? []));
                token = page.nextPageToken as string | undefined;
            } while (token && ++n < MAX_PAGES);
            // More than the cap: what was left out may hold the problem.
            if (token) throw new Refused();
            return all;
        };

        const policy = await call<{
            bindings?: { role?: string; members?: string[] }[];
        }>(policyUrl(profile), { method: 'POST', body: '{}' });
        const iamUrl = CONSOLE + '/iam-admin/iam?project=' + project;
        for (const binding of policy.bindings ?? []) {
            const role = text(binding.role);
            for (const member of binding.members ?? []) {
                if (EVERYONE.has(member))
                    add({
                        severity: 'critical',
                        kind: 'exposure',
                        title: 'Project role granted to everyone',
                        resource: role + ' → ' + member,
                        detail: `${member === 'allUsers' ? 'Anyone on the internet' : 'Anyone with a Google account'} holds ${role} on the whole project.`,
                        fix: {
                            text: observedAdvice(
                                'Remove the binding. If something must be public, grant it on that one resource, never on the project.',
                            ),
                            url: iamUrl,
                        },
                    });
                else if (
                    BASIC_ROLES.has(role) &&
                    !member.startsWith('deleted:')
                )
                    add({
                        severity: member.startsWith('serviceAccount:')
                            ? 'high'
                            : 'medium',
                        kind: 'account',
                        title: member.startsWith('serviceAccount:')
                            ? 'Service account holds a basic role'
                            : 'Basic role granted to people',
                        resource: text(member) + ' · ' + role,
                        detail: member.startsWith('serviceAccount:')
                            ? `${role} lets this service account change almost anything in the project: whoever runs as it, or holds a key of it, can too. New projects give it to the default Compute Engine account.`
                            : `${role} is a basic role: it grants far more than any one job needs.`,
                        fix: {
                            text: 'Replace the basic role with the predefined roles the work needs (the IAM recommender lists them from actual use).',
                            url: iamUrl,
                        },
                    });
            }
        }

        const accounts = await pages<{ email?: string }>(
            accountsUrl(project, 100),
            'accounts',
        );
        const now = Date.now();
        const emails = accounts.map((a) => text(a.email)).filter(Boolean);
        const keysOf: { email: string; keys: UserKey[] }[] = [];
        for (let i = 0; i < emails.length; i += KEY_READS)
            keysOf.push(
                ...(await Promise.all(
                    emails.slice(i, i + KEY_READS).map(async (email) => ({
                        email,
                        keys:
                            (
                                await call<{ keys?: UserKey[] }>(
                                    keysUrl(project, email),
                                )
                            ).keys ?? [],
                    })),
                )),
            );
        for (const { email, keys } of keysOf) {
            for (const key of keys) {
                const created = Date.parse(key.validAfterTime ?? '');
                const days = Number.isFinite(created)
                    ? Math.floor((now - created) / 86_400_000)
                    : undefined;
                const old = days !== undefined && days > KEY_MAX_AGE_DAYS;
                add({
                    severity: old ? 'high' : 'medium',
                    kind: 'account',
                    title: old
                        ? `Service account key older than ${KEY_MAX_AGE_DAYS} days`
                        : 'Service account has a downloadable key',
                    resource: email,
                    detail:
                        'A key file works from anywhere until it is deleted, and copies of it end up in repositories and laptops.' +
                        (days !== undefined
                            ? ` This one was created ${days < 1 ? 'today' : days === 1 ? 'yesterday' : days + ' days ago'}.`
                            : ''),
                    fix: {
                        text: observedAdvice(
                            'Move what uses the key to Workload Identity Federation or an attached service account, then delete the key. If it must stay, rotate it.',
                        ),
                        url:
                            CONSOLE +
                            '/iam-admin/serviceaccounts/details/' +
                            encodeURIComponent(email) +
                            '/keys?project=' +
                            project,
                    },
                });
            }
        }

        const rules = await pages<{
            name?: string;
            disabled?: boolean;
            direction?: string;
            sourceRanges?: string[];
            sourceTags?: string[];
            sourceServiceAccounts?: string[];
            allowed?: { IPProtocol?: string; ports?: string[] }[];
        }>(firewallsUrl(project, 500), 'items').catch((error) => {
            // No Compute Engine in the project: no firewall to read.
            if (error instanceof ServiceOff) return [];
            throw error;
        });
        for (const rule of rules) {
            if (rule.disabled || rule.direction === 'EGRESS') continue;
            // A rule that names no source at all is open to every address.
            const anySource =
                !rule.sourceRanges?.length &&
                !rule.sourceTags?.length &&
                !rule.sourceServiceAccounts?.length;
            if (
                !anySource &&
                !(rule.sourceRanges ?? []).some(
                    (r) => r === '0.0.0.0/0' || r === '::/0',
                )
            )
                continue;
            const all = (rule.allowed ?? []).some(
                (a) =>
                    a.IPProtocol === 'all' ||
                    ((a.IPProtocol === 'tcp' || a.IPProtocol === 'udp') &&
                        !a.ports?.length),
            );
            const admin = (rule.allowed ?? []).some(
                (a) =>
                    (a.IPProtocol === 'tcp' || a.IPProtocol === 'all') &&
                    (!a.ports?.length ||
                        a.ports.some((p) =>
                            ADMIN_PORTS.some((port) => opens(p, port)),
                        )),
            );
            if (!all && !admin) continue;
            add({
                severity: 'critical',
                kind: 'exposure',
                title: all
                    ? 'Firewall opens every port to the internet'
                    : 'Firewall opens SSH or RDP to the internet',
                resource: text(rule.name) || 'firewall rule',
                detail: 'An ingress rule allows 0.0.0.0/0: every instance it targets can be reached from anywhere.',
                fix: {
                    text: observedAdvice(
                        'Limit the source ranges to your own addresses, or remove the rule and reach instances through IAP TCP forwarding (35.235.240.0/20).',
                    ),
                    url:
                        CONSOLE +
                        '/net-security/firewall-manager/firewall-policies/list?project=' +
                        project,
                },
            });
        }
        report.modules.governance = 'read';
    } catch (error) {
        report.modules.governance =
            error instanceof Refused || error instanceof ServiceOff
                ? 'denied'
                : 'failed';
    } finally {
        // What the calls before a refused one found still holds.
        report.findings.push(...findings);
    }
}

/**
 * Whether every read of the Governance module answers, one small call each:
 * an API that is off in the project refuses a read the role was granted, so
 * the IAM policy alone does not prove the scan will read the rest.
 */
export async function gcpGovernanceGranted(profile: Gcp, signal: AbortSignal) {
    const project = profile.projectId ?? profile.projectNumber;
    try {
        const call = caller(await federate(profile, signal, SCOPE), signal);
        const keys = async () => {
            const { accounts } = await call<{
                accounts?: { email?: string }[];
            }>(accountsUrl(project, 1));
            const email = accounts?.[0]?.email;
            if (email) await call(keysUrl(project, email));
        };
        await Promise.all([
            call(policyUrl(profile), { method: 'POST', body: '{}' }),
            keys(),
            // No Compute Engine in the project: no firewall to read.
            call(firewallsUrl(project, 1)).catch((error) => {
                if (!(error instanceof ServiceOff)) throw error;
            }),
        ]);
        return true;
    } catch (error) {
        if (
            error instanceof Refused ||
            error instanceof ServiceOff ||
            // The sign-in itself was refused.
            (error as Error)?.name === 'ProviderRefused'
        )
            return false;
        throw error;
    }
}

/** Whether a firewall port entry ("22", "20-30") covers the port. */
function opens(entry: string, port: string) {
    const [from, to = from] = entry.split('-').map(Number);
    const n = Number(port);
    return n >= from && n <= to;
}

/** Cloud text is data: control characters out, length capped. */
function text(value?: string | null) {
    return (
        (value ?? '')
            // oxlint-disable-next-line no-control-regex -- stripping them is the point
            .replace(/[\u0000-\u001f\u007f]+/g, ' ')
            .trim()
            .slice(0, 300)
            .toWellFormed()
    );
}
