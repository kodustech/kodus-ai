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
    | 'other';

/** The public values a sign-in was made with, for the failed row and Test connection. */
export type SignedWith = {
    issuer?: string;
    roleArn: string;
    region?: string;
    detail?: SignInDetail;
};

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
        "AWS did not accept Kodus's sign-in token. Check that the stack's identity provider and role are still deployed, then use Test connection.",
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
        if (issuer)
            return `In IAM, Identity providers, check there is a provider whose URL is exactly ${issuer}. If it differs or is missing, deploy the current stack as an update.`;
    }
    if (
        cause === 'unknown' &&
        !stage &&
        /^ServiceUnavailable/.test(error ?? '')
    )
        return `The sign-in failed with ${error}. Either Kodus could not create its sign-in token or AWS was unavailable. Run the scan again; if it repeats, ask whoever runs Kodus to check the public dashboard address and the secret store.`;
    return SIGN_IN_TEXT[cause];
}
