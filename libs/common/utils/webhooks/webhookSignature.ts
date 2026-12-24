import { createHmac, timingSafeEqual } from 'crypto';

import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';

/**
 * Proof of origin a delivery carried, read by the webhooks app and checked in
 * the worker. The secret depends on the server the delivery came from, which
 * only the worker knows once it finds the integration, so the receiver
 * forwards what it read instead of judging it.
 *
 * - `hmac`: a signature over the exact bytes received (GitHub hooks created
 *   with a personal token, Bitbucket Cloud/Data Center, Forgejo). The body
 *   travels base64-encoded so the bytes the provider signed are the bytes
 *   checked.
 * - `token`: the secret echoed back as-is (GitLab).
 * - `github-app`: already checked in the receiver against the GitHub App
 *   secret, which is the same for every installation.
 */
export type WebhookSignature =
    | { kind: 'hmac'; digest: string; rawBody: string }
    | { kind: 'token'; token: string }
    | { kind: 'github-app' };

export type WebhookSignatureStatus = 'valid' | 'invalid' | 'missing';

/**
 * Integrations whose webhooks are known to carry their secret. Absent means
 * version 1: created before webhooks were signed, so unsigned deliveries are
 * still accepted for them.
 */
export const SIGNED_WEBHOOK_VERSION = 2;

/**
 * A switch that is on unless it is set to `false`: unset, empty or any other
 * value keeps the protection. Read on every delivery, so a change applies
 * without a restart.
 */
function switchedOn(name: string): boolean {
    return process.env[name]?.trim().toLowerCase() !== 'false';
}

/**
 * Whether deliveries for a version-2 integration are refused when they fail
 * the check. On by default; `CODE_MANAGEMENT_WEBHOOK_SIGNATURE_ENFORCED=false`
 * only logs the verdict. Only a version-2 integration is judged, one whose
 * hooks were all installed with their secret, so an integration that never
 * signed keeps receiving its deliveries until its hooks are upgraded.
 */
export const webhookSignaturePolicy = {
    get enforced(): boolean {
        return switchedOn('CODE_MANAGEMENT_WEBHOOK_SIGNATURE_ENFORCED');
    },
};

/**
 * Whether an integration created before webhooks were signed has its hooks
 * reinstalled with a secret the first time it delivers without one. On by
 * default; `CODE_MANAGEMENT_WEBHOOK_SECRET_UPGRADE=false` leaves existing
 * hooks as they are. The upgrade rewrites the hook of every selected
 * repository through the provider's API; if any of them fails, the
 * integration stays as it was and keeps receiving unsigned deliveries. Hooks
 * set up from the app (a new integration, a repository selection saved) get
 * their secret either way, except an Azure DevOps subscription that already
 * works with the shared token: it is replaced only by the upgrade.
 */
export const webhookSecretUpgradePolicy = {
    get enabled(): boolean {
        return switchedOn('CODE_MANAGEMENT_WEBHOOK_SECRET_UPGRADE');
    },
};

/**
 * Whether a webhook setup puts the secret on a Kodus hook that already
 * exists. The upgrade asks for it; so does an integration already on version
 * 2, which refuses an unsigned delivery: a repository selected after it was
 * marked may bring a hook from before signing, and left as it is that
 * repository would stop being reviewed once refusals are enforced.
 */
export function signsExistingWebhooks(authDetails: unknown): boolean {
    return (
        webhookSecretUpgradePolicy.enabled ||
        webhookVersionOf(authDetails) >= SIGNED_WEBHOOK_VERSION
    );
}

function rootSecret(): string {
    const secret = process.env.CODE_MANAGEMENT_WEBHOOK_TOKEN;
    if (!secret) {
        throw new Error('CODE_MANAGEMENT_WEBHOOK_TOKEN is required.');
    }
    return secret;
}

/**
 * The key repository secrets and Azure tokens are made with. Kept apart from
 * the root secret, which signs GitHub App deliveries, so a value made with one
 * is never a valid value of the other.
 */
function derivationKey(): string {
    return createHmac('sha256', rootSecret())
        .update('kodus:webhook-derivation:v1')
        .digest('hex');
}

/**
 * Where a webhook lives: one repository on one server. Kodus keeps a single
 * webhook per repository, shared by every integration that connects it, so
 * the secret belongs to the repository and not to an integration.
 */
export type WebhookSecretScope = {
    platformType: PlatformType;
    /** `authDetails.host` of the integration; absent for the cloud provider. */
    host?: string | null;
    repositoryId: string | number;
};

const CLOUD_HOSTS: Partial<Record<PlatformType, string>> = {
    [PlatformType.GITHUB]: 'github.com',
    [PlatformType.GITLAB]: 'gitlab.com',
    [PlatformType.BITBUCKET]: 'bitbucket.org',
};

function serverOf(platformType: PlatformType, host?: string | null): string {
    const value = host?.trim();
    if (!value) {
        return CLOUD_HOSTS[platformType] ?? '';
    }
    // Azure DevOps is scoped by an organization name, not an address: read as
    // one, `a/b` and `a?b` would both come out as `a`.
    if (platformType === PlatformType.AZURE_REPOS) {
        return value.toLowerCase();
    }
    try {
        return new URL(
            /^https?:\/\//i.test(value) ? value : `https://${value}`,
        ).host.toLowerCase();
    } catch {
        return value.toLowerCase();
    }
}

/**
 * The secret registered on a repository's webhook: one per repository and
 * server, since repository ids repeat across servers.
 */
export function deriveWebhookSecret(scope: WebhookSecretScope): string {
    const server = serverOf(scope.platformType, scope.host);
    return createHmac('sha256', derivationKey())
        .update(
            `webhook:${scope.platformType}:${server}:${String(scope.repositoryId)}`,
        )
        .digest('hex');
}

/**
 * The secret configured on the GitHub App, which one App shares across every
 * installation: the root secret.
 */
function githubAppSecret(): string {
    return rootSecret();
}

function hmacHex(secret: string, body: Buffer): string {
    return createHmac('sha256', secret).update(body).digest('hex');
}

function sameText(a: string, b: string): boolean {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && timingSafeEqual(left, right);
}

function header(
    headers: Record<string, string | string[] | undefined>,
    name: string,
): string | undefined {
    const value = headers[name];
    return Array.isArray(value) ? value[0] : value || undefined;
}

function hexDigest(value: string | undefined): string | undefined {
    const digest = value
        ?.trim()
        .replace(/^sha256=/i, '')
        .trim()
        .toLowerCase();
    return digest && /^[0-9a-f]{64}$/.test(digest) ? digest : undefined;
}

/**
 * Reads the proof of origin from a delivery. Returns null when the delivery
 * carried none, which is what every webhook created before signing sends.
 */
export function readWebhookSignature(
    platformType: PlatformType,
    headers: Record<string, string | string[] | undefined>,
    rawBody: Buffer | undefined,
): WebhookSignature | null {
    if (platformType === PlatformType.GITLAB) {
        const token = header(headers, 'x-gitlab-token');
        return token ? { kind: 'token', token } : null;
    }

    let signatureHeader: string | undefined;
    switch (platformType) {
        case PlatformType.GITHUB:
            signatureHeader = header(headers, 'x-hub-signature-256');
            break;
        case PlatformType.BITBUCKET:
            signatureHeader = header(headers, 'x-hub-signature');
            break;
        case PlatformType.FORGEJO:
            signatureHeader =
                header(headers, 'x-forgejo-signature') ??
                header(headers, 'x-gitea-signature') ??
                header(headers, 'x-hub-signature-256');
            break;
        default:
            return null;
    }

    if (!signatureHeader) {
        return null;
    }

    // A header that is present but unreadable, or a body that was not kept,
    // is a delivery that cannot be verified: report it as signed so it is
    // judged invalid, never as unsigned.
    const digest = hexDigest(signatureHeader) ?? '';
    const body = rawBody ?? Buffer.alloc(0);

    if (
        platformType === PlatformType.GITHUB &&
        digest &&
        sameText(hmacHex(githubAppSecret(), body), digest)
    ) {
        return { kind: 'github-app' };
    }

    return { kind: 'hmac', digest, rawBody: body.toString('base64') };
}

/**
 * Azure DevOps cannot sign a service hook, so the repository's secret travels
 * in the subscription URL (`?token=`). The prefix tells it apart from the
 * legacy shared token, which is only accepted from
 * integrations that have not moved to signed webhooks yet.
 *
 * The receiver cannot tell which repository a delivery is for, so the token
 * also carries a tag the receiver can check by itself: every value let
 * through was issued by this instance, exactly as with the token used before.
 * Which repository it belongs to is then checked in the worker.
 */
const AZURE_TOKEN_PREFIX = 'v2.';

function azureIssuedTag(secret: string): string {
    return createHmac('sha256', derivationKey())
        .update(`webhook:azure-token:${secret}`)
        .digest('hex');
}

/** The `token` query value of a repository's Azure DevOps subscription. */
export function azureWebhookToken(scope: {
    organizationName: string;
    repositoryId: string | number;
}): string {
    const secret = deriveWebhookSecret({
        platformType: PlatformType.AZURE_REPOS,
        host: scope.organizationName,
        repositoryId: scope.repositoryId,
    });
    return `${AZURE_TOKEN_PREFIX}${secret}.${azureIssuedTag(secret)}`;
}

/** A `token` query value with the prefix that this instance did not issue. */
export const AZURE_TOKEN_NOT_ISSUED = 'not-issued' as const;

/**
 * The proof an Azure DevOps delivery carried, from its `token` query value.
 * Null for the token used before repositories had their own, which the
 * receiver checks on its own. `AZURE_TOKEN_NOT_ISSUED` for a value with the
 * prefix that was not issued here: the receiver refuses it, whatever the
 * integration it names.
 */
export function readAzureWebhookSignature(
    token: string | undefined,
): WebhookSignature | null | typeof AZURE_TOKEN_NOT_ISSUED {
    if (!token?.startsWith(AZURE_TOKEN_PREFIX)) {
        return null;
    }

    const [secret, tag, ...rest] = token
        .slice(AZURE_TOKEN_PREFIX.length)
        .split('.');
    if (
        !secret ||
        !tag ||
        rest.length ||
        !sameText(tag, azureIssuedTag(secret))
    ) {
        return AZURE_TOKEN_NOT_ISSUED;
    }

    return { kind: 'token', token: secret };
}

/**
 * Checks a delivery against the secret of the repository it is for, on the
 * server of the integration that connects it.
 */
export function verifyWebhookSignature(
    signature: WebhookSignature | null | undefined,
    scope: WebhookSecretScope,
): WebhookSignatureStatus {
    if (!signature) {
        return 'missing';
    }

    switch (signature.kind) {
        case 'github-app':
            return 'valid';
        case 'token':
            return sameText(signature.token, deriveWebhookSecret(scope))
                ? 'valid'
                : 'invalid';
        case 'hmac': {
            if (!signature.digest) {
                return 'invalid';
            }
            const expected = hmacHex(
                deriveWebhookSecret(scope),
                Buffer.from(signature.rawBody ?? '', 'base64'),
            );
            return sameText(expected, signature.digest) ? 'valid' : 'invalid';
        }
        default:
            return 'invalid';
    }
}

/**
 * Whether an integration refuses a delivery for one of its repositories, for
 * paths that look the integration up on their own: refusals are enforced, the
 * integration is on version 2, and the signature does not verify for that
 * repository. The same verdict the webhook context gives.
 */
export function integrationRefusesDelivery(params: {
    platformType: PlatformType;
    repositoryId: string;
    authDetails: unknown;
    signature: WebhookSignature | null | undefined;
}): boolean {
    const { platformType, repositoryId, authDetails, signature } = params;
    if (
        !webhookSignaturePolicy.enforced ||
        webhookVersionOf(authDetails) < SIGNED_WEBHOOK_VERSION
    ) {
        return false;
    }
    const details = authDetails as { orgName?: string; host?: string };
    return (
        verifyWebhookSignature(signature, {
            platformType,
            // Azure DevOps scopes a repository by its organization.
            host:
                platformType === PlatformType.AZURE_REPOS
                    ? details?.orgName
                    : details?.host,
            repositoryId,
        }) !== 'valid'
    );
}

export function webhookVersionOf(authDetails: unknown): number {
    const version = Number(
        (authDetails as { webhookVersion?: unknown })?.webhookVersion,
    );
    return Number.isFinite(version) && version > 0 ? version : 1;
}
