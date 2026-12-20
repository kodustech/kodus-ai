/**
 * Why a cloud refused Kodus's sign-in, from the error it answered, so the
 * screen names one cause and one action instead of an error name. Pure,
 * no imports: the web bundles it. The provider's message is matched, never
 * kept or shown.
 */
export type SignInCause =
    | 'issuer-changed'
    | 'token-rejected'
    | 'trust-denied'
    | 'expired'
    | 'signer-unavailable'
    | 'network'
    | 'kodus-address'
    | 'kodus-signer'
    | 'aws-unavailable'
    | 'unknown';

/**
 * Where a sign-in failed: Kodus issuing its own token (three kinds, the
 * first two named causes) or AWS answering the token exchange.
 */
export type SignInStage =
    'kodus-address' | 'kodus-signer' | 'kodus-token' | 'aws';

const AWS_BUSY =
    /^(Throttling|TooManyRequests|ServiceUnavailable|InternalFailure|InternalServer|RequestLimit)/;

export function signInCause(
    name = '',
    message = '',
    stage?: SignInStage,
    httpStatus?: number,
): SignInCause {
    // Our side first: a ServiceUnavailable from Kodus's own token issue is
    // never AWS being busy.
    if (stage === 'kodus-address' || stage === 'kodus-signer') return stage;
    if (stage === 'kodus-token') return 'unknown';
    if (stage === 'aws' && (AWS_BUSY.test(name) || (httpStatus ?? 0) >= 500))
        return 'aws-unavailable';
    // AWS answers this when no OIDC provider in the account matches the
    // issuer Kodus signs with: the stack trusts an older Kodus address.
    if (/No OpenIDConnect provider found/i.test(message))
        return 'issuer-changed';
    if (/^(InvalidIdentityToken|IDPRejectedClaim)/.test(name))
        return 'token-rejected';
    if (/^AccessDenied/.test(name)) return 'trust-denied';
    if (/^Expired/.test(name)) return 'expired';
    if (/^IDPCommunicationError/.test(name)) return 'signer-unavailable';
    if (/Timeout|Abort|ENOTFOUND|ECONN|NetworkingError|EAI_AGAIN/i.test(name))
        return 'network';
    return 'unknown';
}

/**
 * What AWS's message narrowed a refused sign-in down to, in a closed set.
 * The message is matched here and dropped: never stored, never shown.
 */
export type SignInDetail =
    | 'no-provider-for-issuer'
    | 'key-fetch-failed'
    | 'audience-mismatch'
    | 'token-expired'
    | 'thumbprint-mismatch'
    | 'issuer-mismatch'
    | 'claim-invalid'
    | 'token-malformed'
    | 'other';

/** The public values a sign-in was made with, for the failed row and Test connection. */
export type SignedWith = {
    issuer?: string;
    roleArn: string;
    region?: string;
    detail?: SignInDetail;
    /**
     * The issuer the stack was set up for when its template was last handed
     * out. Display only: never read for discovery or signing.
     */
    stackIssuer?: string;
};

const STACK_ISSUER =
    /^https:\/\/[^/\s?#]+\/api\/proxy\/api\/cloud-identity\/c_[a-f0-9]{32}$/;

/** Whether a value has the shape of an issuer Kodus puts in a template. */
export function isStackIssuer(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        STACK_ISSUER.test(value) &&
        URL.canParse(value)
    );
}

/**
 * True for a dashboard address made from an IP (it changes when the host
 * moves): sslip.io and nip.io names, a bare IP, localhost, traefik.me.
 */
export function isDerivedDevHost(host: string): boolean {
    const h = host.trim().toLowerCase().replace(/\.$/, '');
    const bare = h.startsWith('[') ? h.slice(1, h.indexOf(']')) : h;
    if (/^\d{1,3}(\.\d{1,3}){3}(:\d+)?$/.test(bare)) return true;
    if (h.startsWith('[') || /^[0-9a-f:]*:[0-9a-f:.]*$/.test(bare)) return true;
    const name = h.replace(/:\d+$/, '');
    return (
        name === 'localhost' ||
        /\.localhost$/.test(name) ||
        /^\d{1,3}([-.]\d{1,3}){3}\.(sslip|nip)\.io$/.test(name) ||
        /(^|\.)traefik\.me$/.test(name)
    );
}

/**
 * The closed detail of an AWS answer to the token exchange. Only token
 * refusals carry one; every other cause is already specific.
 */
export function signInDetail(
    name = '',
    message = '',
    stage?: SignInStage,
    httpStatus?: number,
): SignInDetail | undefined {
    const cause = signInCause(name, message, stage, httpStatus);
    if (cause === 'issuer-changed') return 'no-provider-for-issuer';
    if (cause !== 'token-rejected') return undefined;
    if (/(retriev|fetch)\w*[^.]{0,40}key/i.test(message))
        return 'key-fetch-failed';
    if (/audience/i.test(message)) return 'audience-mismatch';
    if (/expired/i.test(message)) return 'token-expired';
    // Loose on purpose: only the key-retrieval wording is confirmed in the AWS docs.
    if (/thumbprint|certificate[^.]{0,40}(match|trust)/i.test(message))
        return 'thumbprint-mismatch';
    if (/\bissuer\b|\biss\b[^.]{0,30}(match|invalid|incorrect)/i.test(message))
        return 'issuer-mismatch';
    if (
        /(missing|invalid|incorrect)[^.]{0,30}(claim|subject|sub\b)/i.test(
            message,
        )
    )
        return 'claim-invalid';
    if (
        /(malformed|could not be parsed|cannot be parsed|invalid (token|jwt)|signature)/i.test(
            message,
        )
    )
        return 'token-malformed';
    return 'other';
}

/** Whether a read error means the role was not granted that call, or the read failed for another reason. */
export function moduleFailure(error: unknown): 'denied' | 'failed' {
    const e = error as {
        name?: unknown;
        $metadata?: { httpStatusCode?: number };
    };
    const name = String(e?.name ?? '');
    return /AccessDenied|Unauthorized|NotAuthorized|AuthorizationError|Forbidden|AccessForbidden|InvalidAccessException/i.test(
        name,
    ) || e?.$metadata?.httpStatusCode === 403
        ? 'denied'
        : 'failed';
}

/**
 * Why a cloud account was not read, in a closed set: the sign-in causes
 * above and the ones that happen after it. Never a provider message.
 */
export type AccountCause =
    | SignInCause
    | 'timeout'
    | 'cancelled'
    | 'internal'
    | 'read-error'
    | 'all-modules-denied';

/** The category of an error thrown while reading an account, never its message. */
export function failureCause(
    error: unknown,
): 'timeout' | 'internal' | 'read-error' {
    const name = String((error as { name?: unknown })?.name ?? '');
    if (/^(AbortError|TimeoutError)$/.test(name)) return 'timeout';
    if (/^Mongo/.test(name)) return 'internal';
    return 'read-error';
}

const TRANSIENT: AccountCause[] = [
    'expired',
    'signer-unavailable',
    'kodus-signer',
    'aws-unavailable',
    'network',
    'timeout',
    'internal',
];
/** Whether running the scan again can fix it without anyone changing anything. */
export const isTransient = (cause: AccountCause) => TRANSIENT.includes(cause);

/** One sentence per cause: what happened and the one thing to do. */
export const SIGN_IN_TEXT: Record<AccountCause, string> = {
    'issuer-changed':
        "The account's stack trusts an older Kodus address. Edit the connection and deploy the stack it gives as an update: it trusts the current address, and CloudFormation replaces the identity provider.",
    'token-rejected':
        "AWS did not accept Kodus's sign-in token. Check that the stack's identity provider and role are still deployed and that the Kodus address opens from the internet over HTTPS, then use Test connection.",
    'trust-denied':
        "The role does not trust this connection. Check that the role in the connection is the stack's role and that its trust policy was not edited, then use Test connection.",
    'expired': 'The sign-in expired before AWS answered. Run the scan again.',
    'signer-unavailable':
        'AWS could not reach Kodus to check the sign-in. Run the scan again; if it repeats, the Kodus address may not be reachable from AWS.',
    'network': 'Kodus could not reach AWS. Run the scan again.',
    'kodus-address':
        'Kodus could not create its sign-in token: the address Kodus signs with is not a public HTTPS address. This is on the Kodus side, not your AWS stack. Ask whoever runs Kodus to set a public HTTPS dashboard address (API_FRONTEND_URL), then run the scan again. Do not redeploy the stack.',
    'kodus-signer':
        'Kodus could not create its sign-in token because its secret store did not answer (retried once). This is on the Kodus side, not your AWS stack. Run the scan again; if it repeats, ask whoever runs Kodus to check the secret store, or contact support.',
    'aws-unavailable':
        'AWS was busy or unavailable when Kodus signed in (retried once). Try again later. Nothing needs to change in your stack.',
    'unknown':
        'The sign-in failed and Kodus could not tell why. Use Test connection to see the cause, the issuer and the role. If it repeats, contact support.',
    'timeout':
        'The read ran out of time (90 s). Run the scan again; if it repeats, narrow the connection to fewer buckets.',
    'internal':
        'Kodus could not save or load the read. Run the scan again; if it repeats, contact support.',
    'read-error':
        'The read stopped on an unexpected error. Use Test connection to see the cause, the issuer and the role.',
    'all-modules-denied':
        'AWS signed Kodus in but refused every read. Edit the connection and deploy the stack it gives as an update: it grants the read-only access again.',
    'cancelled': 'The scan was cancelled before this account was read.',
};

const DETAIL_TEXT: Partial<Record<SignInDetail, (issuer: string) => string>> = {
    'thumbprint-mismatch': (i) =>
        `AWS does not trust the certificate of ${i}. In IAM, Identity providers, open the provider for that address and update its thumbprint, or deploy the current stack as an update.`,
    'issuer-mismatch': (i) =>
        `The token names an address that the provider in your stack does not list. Deploy the current stack as an update so the provider URL is exactly ${i}.`,
    'claim-invalid': () =>
        'AWS refused a claim in the sign-in token (subject or audience). Deploy the current stack as an update; its role trusts this connection by id.',
    'token-malformed': () =>
        'AWS could not read the sign-in token. This is on the Kodus side; run the scan again, and contact support if it repeats.',
    'other': (i) =>
        `AWS refused the sign-in and Kodus could not tell why. Check that ${i} opens from the internet over HTTPS, then use Test connection.`,
};

/** Causes that happen after AWS accepted the sign-in. */
const AFTER_SIGN_IN: AccountCause[] = [
    'timeout',
    'read-error',
    'all-modules-denied',
    'internal',
    'cancelled',
];

/**
 * The lead of a failed account: 'Kodus tried to sign in as X to R.' when the
 * sign-in was refused, 'Kodus signed in as X to R.' only when AWS accepted it
 * and a later read failed. Empty without a role.
 */
export const isRefusedSignIn = (cause?: AccountCause) =>
    !!cause && !AFTER_SIGN_IN.includes(cause);

export function signInLead(
    cause: AccountCause | undefined,
    issuer: string | undefined,
    role: string | undefined,
): string {
    if (!role) return '';
    const verb =
        cause && AFTER_SIGN_IN.includes(cause)
            ? 'signed in'
            : 'tried to sign in';
    return `Kodus ${verb}${issuer ? ` as ${issuer}` : ''} to ${role}.`;
}

/** The host of an issuer, for isDerivedDevHost. */
function hostOf(issuer: string): string | undefined {
    return URL.canParse(issuer) ? new URL(issuer).hostname : undefined;
}

/**
 * What to add to a refused sign-in about the address: both issuers when both
 * are known, that it changed when they differ, and that an IP-derived address
 * moves with its host. Nothing is invented for a record without a stack issuer.
 */
export function addressNotes(issuer?: string, stackIssuer?: string): string {
    const notes: string[] = [];
    if (issuer && stackIssuer) {
        notes.push(`Stack trusts: ${stackIssuer}. Kodus signs as: ${issuer}.`);
        if (issuer !== stackIssuer)
            notes.push(
                `The stack was set up for ${stackIssuer}. Kodus now signs as ${issuer}. The address changed: edit the connection and deploy the stack as an update.`,
            );
    }
    const host = issuer && hostOf(issuer);
    if (host && isDerivedDevHost(host))
        notes.push(
            'This address comes from an IP and changes when the host moves. Use a fixed HTTPS address for the dashboard, then deploy the stack as an update.',
        );
    return notes.join(' ');
}

/**
 * The sentence for a failed account. A record from before the stage was kept
 * has cause 'unknown' and a ServiceUnavailable name: it could be either side.
 */
export function signInText(
    cause: AccountCause,
    error?: string,
    stage?: 'kodus' | 'aws',
    detail?: SignInDetail,
    issuer?: string,
) {
    if (cause === 'token-rejected') {
        if (detail === 'key-fetch-failed' && issuer)
            return `AWS could not fetch Kodus's signing keys from ${issuer}. Check that the address is reachable from the internet over HTTPS, then use Test connection.`;
        if (detail === 'audience-mismatch')
            return 'The identity provider in your stack lists a different audience than Kodus signs for. Edit the connection and deploy the stack as an update.';
        if (detail === 'token-expired') return SIGN_IN_TEXT.expired;
        if (issuer && detail && DETAIL_TEXT[detail])
            return DETAIL_TEXT[detail](issuer);
        if (issuer)
            return `In IAM, Identity providers, check there is a provider whose URL is exactly ${issuer}. If it differs or is missing, deploy the current stack as an update. Also check that ${issuer} opens from the internet over HTTPS.`;
    }
    if (
        cause === 'unknown' &&
        !stage &&
        /^ServiceUnavailable/.test(error ?? '')
    )
        return `The sign-in failed with ${error}. Either Kodus could not create its sign-in token or AWS was unavailable. Run the scan again; if it repeats, ask whoever runs Kodus to check the public dashboard address and the secret store.`;
    return SIGN_IN_TEXT[cause];
}
