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
    /** Google Cloud or Azure answered no: they do not say which part of the trust is wrong. */
    | 'provider-refused'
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
    if (name === 'ProviderRefused') return 'provider-refused';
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
 * What a failed probe says of a grant: refused is not granted. A timeout, a
 * throttled call or a provider's own error says nothing, and is thrown on.
 */
export function notGranted(error: unknown): false {
    if (moduleFailure(error) === 'denied') return false;
    throw error;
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
    | 'all-modules-denied'
    | 'no-buckets';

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
    'network': 'Kodus could not reach the cloud provider. Run the scan again.',
    'provider-refused':
        'The cloud provider did not accept Kodus: the access you deployed was removed, turned off or changed. Edit the connection and deploy its setup again, then use Test connection.',
    'kodus-address':
        'Kodus could not create its sign-in token: the address Kodus signs with is not a public HTTPS address. This is on the Kodus side, not your cloud setup. Ask whoever runs Kodus to set a public HTTPS dashboard address (API_FRONTEND_URL), then run the scan again. Do not deploy the setup again.',
    'kodus-signer':
        'Kodus could not create its sign-in token because its secret store did not answer (retried once). This is on the Kodus side, not your cloud setup. Run the scan again; if it repeats, ask whoever runs Kodus to check the secret store, or contact support.',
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
        'The cloud provider signed Kodus in but refused every read. Edit the connection and deploy the setup it gives as an update: it grants the read-only access again.',
    'cancelled': 'The scan was cancelled before this account was read.',
    'no-buckets':
        'This connection names no buckets, so nothing was read. Edit the connection and list the ones to check, or run the scan on the repository whose Terraform declares them.',
};

/** Details with their own sentence; 'other' is built in signInText from what is known. */
const DETAIL_TEXT: Partial<Record<SignInDetail, (issuer: string) => string>> = {
    'thumbprint-mismatch': (i) =>
        `AWS refused the sign-in because it does not trust the HTTPS certificate of ${i}, so the account was not read. Open the provider for that address in the AWS console (IAM, Identity providers) and update its thumbprint, or deploy the current stack as an update.`,
    'issuer-mismatch': (i) =>
        `The token names an address that the provider in your stack does not list. Deploy the current stack as an update so the provider URL is exactly ${i}.`,
    'claim-invalid': () =>
        'AWS refused a claim in the sign-in token (subject or audience). Deploy the current stack as an update; its role trusts this connection by id.',
    'token-malformed': () =>
        'AWS could not read the sign-in token. This is on the Kodus side; run the scan again, and contact support if it repeats.',
};

/** Causes that happen after AWS accepted the sign-in. */
const AFTER_SIGN_IN: AccountCause[] = [
    'timeout',
    'read-error',
    'all-modules-denied',
    'internal',
    'cancelled',
    'no-buckets',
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

const IP_HOST_NOTE =
    'This address comes from an IP and changes when the host moves. Use a fixed HTTPS address for the dashboard, then deploy the stack as an update.';

const SAME_ADDRESS_NOTE =
    'Kodus cannot see which address the stack in AWS trusts: if it was deployed before the last template, deploy it again as an update.';

/** The note for a dashboard address made from an IP, or ''. */
export function ipHostNote(issuer?: string): string {
    const host = issuer && hostOf(issuer);
    return host && isDerivedDevHost(host) ? IP_HOST_NOTE : '';
}

/**
 * What to add to a refused sign-in about the address: that it changed when
 * the two differ, that Kodus cannot see the stack's when they do not, and that an IP-derived address
 * moves with its host. Nothing is invented for a record without a stack issuer.
 */
export function addressNotes(issuer?: string, stackIssuer?: string): string {
    const notes: string[] = [];
    if (issuer && stackIssuer) {
        notes.push(
            issuer === stackIssuer
                ? SAME_ADDRESS_NOTE
                : `The last template Kodus gave was for ${stackIssuer}. Kodus now signs as ${issuer}. The address changed: edit the connection and deploy the stack as an update.`,
        );
    }
    const ip = ipHostNote(issuer);
    if (ip) notes.push(ip);
    return notes.join(' ');
}

const providerCheck = (i: string) =>
    `In the AWS console, IAM, Identity providers (the list of who may sign in without a key), check there is a provider whose URL is exactly ${i}. If it differs or is missing, deploy the current stack as an update.`;
const opensCheck = (i: string) =>
    `Also check that ${i} opens from the internet over HTTPS.`;
const LIST_PROVIDERS =
    'To list the provider URLs yourself, run: aws iam list-open-id-connect-providers.';
const TERRAFORM_NOTE =
    'If your role comes from Terraform, make sure the CloudFormation stack does not also own it. Kodus did not check this.';

/**
 * The cause and the one action first, the diagnostics after, for a token
 * AWS refused. The cause is chosen by what is known about the stack's
 * address; a stack issuer that was never stored is said, never guessed.
 */
function tokenRejectedText(
    detail: SignInDetail | undefined,
    issuer: string,
    stackIssuer: string | null | undefined,
    stored: boolean,
    terraformRole: boolean,
): string {
    const lines: string[] = [];
    const differs = !!stackIssuer && stackIssuer !== issuer;
    if (differs && (detail === 'other' || !detail)) {
        lines.push(
            `The last template Kodus gave was for ${stackIssuer}. Kodus now signs as ${issuer}. Edit the connection, deploy the stack as an update so the identity provider URL (IssuerUrl) is ${issuer}, then use Test connection.`,
        );
    } else if (detail === 'other' && !stored) {
        lines.push(
            `AWS refused the sign-in and Kodus could not tell why. Kodus does not have the address the stack was set up for. Most likely cause: your AWS stack trusts the address Kodus had when the stack was created, and this connection did not keep that address. If Kodus's address has changed since, deploy the stack as an update so the identity provider URL is exactly ${issuer}, then use Test connection.`,
        );
    } else if (detail === 'other') {
        lines.push(
            `AWS refused the sign-in. Kodus gave a template for ${issuer} but cannot see whether it was deployed. Most likely cause: the stack in AWS still trusts an older address. Deploy the latest template as a stack update, wait for UPDATE_COMPLETE, then use Test connection.`,
        );
    } else if (detail && DETAIL_TEXT[detail]) {
        lines.push(DETAIL_TEXT[detail](issuer));
    }
    // issuer-mismatch already names the exact provider URL to check.
    if (detail !== 'issuer-mismatch') lines.push(providerCheck(issuer));
    if (detail === 'other' || !detail) lines.push(LIST_PROVIDERS);
    if (
        (detail === 'other' || !detail) &&
        !/opens from the internet over HTTPS/.test(lines.join(' '))
    )
        lines.push(opensCheck(issuer));
    if (detail === 'other' && terraformRole) lines.push(TERRAFORM_NOTE);
    return lines.join(' ');
}

/**
 * The sentence for a failed account. A record from before the stage was kept
 * has cause 'unknown' and a ServiceUnavailable name: it could be either side.
 * stackIssuerStored is false for a connection made before the stack issuer
 * was kept; it defaults to whether a stack issuer was given.
 */
export function signInText(
    cause: AccountCause,
    error?: string,
    stage?: 'kodus' | 'aws',
    detail?: SignInDetail,
    issuer?: string,
    stackIssuer?: string | null,
    stackIssuerStored?: boolean,
    terraformRole?: boolean,
) {
    if (cause === 'token-rejected') {
        if (detail === 'key-fetch-failed' && issuer)
            return `AWS could not fetch Kodus's signing keys from ${issuer}. Check that the address is reachable from the internet over HTTPS, then use Test connection.`;
        if (detail === 'audience-mismatch')
            return 'The identity provider in your stack lists a different audience than Kodus signs for. Edit the connection and deploy the stack as an update.';
        if (detail === 'token-expired') return SIGN_IN_TEXT.expired;
        if (detail === 'token-malformed' && issuer && DETAIL_TEXT[detail])
            return DETAIL_TEXT[detail](issuer);
        if (issuer)
            return tokenRejectedText(
                detail,
                issuer,
                stackIssuer,
                stackIssuerStored ?? !!stackIssuer,
                !!terraformRole,
            );
    }
    if (
        cause === 'unknown' &&
        !stage &&
        /^ServiceUnavailable/.test(error ?? '')
    )
        return `The sign-in failed with ${error}. Either Kodus could not create its sign-in token or AWS was unavailable. Run the scan again; if it repeats, ask whoever runs Kodus to check the public dashboard address and the secret store.`;
    return SIGN_IN_TEXT[cause];
}

export type SignInReportInput = {
    cause: AccountCause;
    error?: string;
    stage?: 'kodus' | 'aws';
    detail?: SignInDetail;
    signedWith?: SignedWith;
    terraformRole?: boolean;
};

/**
 * The cause and the one action, for a token AWS refused over the address. The
 * full text repeats a long address for each check: screens keep it behind
 * "Details". Undefined when the full text is all there is to say.
 */
export function signInShort(input: SignInReportInput): string | undefined {
    const { cause, signedWith: w } = input;
    const detail = input.detail ?? w?.detail;
    if (cause !== 'token-rejected' || (detail && detail !== 'other') || !w)
        return undefined;
    const update =
        'Edit the connection, deploy the stack as an update, then use Test connection.';
    return w.stackIssuer && w.issuer && w.stackIssuer !== w.issuer
        ? `The address of your Kodus changed, and AWS still trusts the old one. ${update}`
        : `AWS refused the sign-in. Most likely the stack still trusts an older address of your Kodus. ${update}`;
}

/**
 * The whole text of a failed account, one order for the row, the report and
 * the screens: the lead, the cause and the one action, the diagnostics, the
 * address note, then the error name.
 */
export function signInReport(input: SignInReportInput): string {
    const { cause, error, stage, signedWith: w } = input;
    const refused = isRefusedSignIn(cause);
    const text = signInText(
        cause,
        error,
        stage,
        input.detail ?? w?.detail,
        w?.issuer,
        w?.stackIssuer,
        !!w?.stackIssuer,
        input.terraformRole,
    );
    // For a refused token the cause line already names a changed address:
    // only an unchanged pair is shown as two values.
    const note =
        cause === 'token-rejected' && w?.issuer
            ? [
                  w.stackIssuer === w.issuer && SAME_ADDRESS_NOTE,
                  ipHostNote(w.issuer),
              ]
                  .filter(Boolean)
                  .join(' ')
            : refused
              ? addressNotes(w?.issuer, w?.stackIssuer)
              : '';
    const ours = cause === 'kodus-address' || cause === 'kodus-signer';
    // The name is Kodus's own when Google Cloud or Azure said no: it adds nothing.
    const errorLine =
        error && cause !== 'provider-refused'
            ? refused && !ours && cause !== 'network'
                ? `AWS said: ${error}.`
                : `Error: ${error}.`
            : '';
    // The address is long: the lead leaves it out when the cause names it.
    const issuer = w?.issuer && text.includes(w.issuer) ? undefined : w?.issuer;
    return [signInLead(cause, issuer, w?.roleArn), text, note, errorLine]
        .filter(Boolean)
        .join(' ');
}
