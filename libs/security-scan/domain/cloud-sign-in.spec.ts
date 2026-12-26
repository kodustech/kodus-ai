import {
    SIGN_IN_TEXT,
    failureCause,
    isTransient,
    signInCause,
    signInText,
    signInDetail,
    signInLead,
    signInReport,
    addressNotes,
    isDerivedDevHost,
    isStackIssuer,
    moduleFailure,
    type AccountCause,
} from './cloud-sign-in';

it('names why the cloud refused the sign-in, from the error AWS answered', () => {
    // The stack trusts an older Kodus address: AWS finds no matching provider.
    expect(
        signInCause(
            'InvalidIdentityToken',
            'No OpenIDConnect provider found in your account for https://old.example/api/proxy/api/cloud-identity/c_1',
        ),
    ).toBe('issuer-changed');
    expect(
        signInCause('InvalidIdentityToken', 'Incorrect token audience'),
    ).toBe('token-rejected');
    expect(
        signInCause(
            'AccessDenied',
            'Not authorized to perform sts:AssumeRoleWithWebIdentity',
        ),
    ).toBe('trust-denied');
    expect(signInCause('ExpiredTokenException')).toBe('expired');
    expect(signInCause('IDPCommunicationError')).toBe('signer-unavailable');
    expect(signInCause('TimeoutError')).toBe('network');
    expect(signInCause('Error')).toBe('unknown');
    expect(signInCause()).toBe('unknown');
});

it('gives every cause one action, and the address change the stack update', () => {
    for (const text of Object.values(SIGN_IN_TEXT)) expect(text).toMatch(/\.$/);
    expect(SIGN_IN_TEXT['issuer-changed']).toMatch(/older Kodus address/);
    expect(SIGN_IN_TEXT['issuer-changed']).toMatch(/update/);
});

it('has a sentence for every cause and calls only the transient ones transient', () => {
    const causes = Object.keys(SIGN_IN_TEXT) as AccountCause[];
    expect(causes.sort()).toEqual(
        [
            'issuer-changed',
            'token-rejected',
            'trust-denied',
            'expired',
            'signer-unavailable',
            'network',
            'kodus-address',
            'kodus-signer',
            'aws-unavailable',
            'provider-refused',
            'unknown',
            'timeout',
            'cancelled',
            'internal',
            'read-error',
            'all-modules-denied',
            'no-buckets',
        ].sort(),
    );
    expect(causes.filter(isTransient).sort()).toEqual(
        [
            'expired',
            'signer-unavailable',
            'kodus-signer',
            'aws-unavailable',
            'network',
            'timeout',
            'internal',
        ].sort(),
    );
    expect(failureCause({ name: 'AbortError' })).toBe('timeout');
    expect(failureCause({ name: 'MongoServerError' })).toBe('internal');
    expect(failureCause(new Error('x'))).toBe('read-error');
});

it('attributes a ServiceUnavailable to the side that threw it', () => {
    // Kodus's own token issue throws ServiceUnavailableException: never AWS busy.
    expect(
        signInCause('ServiceUnavailableException', '', 'kodus-address'),
    ).toBe('kodus-address');
    expect(signInCause('ServiceUnavailableException', '', 'kodus-signer')).toBe(
        'kodus-signer',
    );
    expect(signInCause('ServiceUnavailableException', '', 'kodus-token')).toBe(
        'unknown',
    );
    expect(signInCause('ServiceUnavailable', '', 'aws')).toBe(
        'aws-unavailable',
    );
    expect(signInCause('ThrottlingException', '', 'aws')).toBe(
        'aws-unavailable',
    );
    expect(signInCause('Whatever', '', 'aws', 503)).toBe('aws-unavailable');
    // Without a stage a ServiceUnavailable is not claimed for AWS.
    expect(signInCause('ServiceUnavailableException')).toBe('unknown');
    expect(isTransient('aws-unavailable')).toBe(true);
    expect(isTransient('kodus-signer')).toBe(true);
    expect(isTransient('kodus-address')).toBe(false);
});

it('never tells anyone to redeploy for a cause that is not the stack', () => {
    for (const c of [
        'kodus-address',
        'kodus-signer',
        'aws-unavailable',
        'unknown',
    ] as const)
        expect(SIGN_IN_TEXT[c]).not.toMatch(
            /(?<!not )redeploy the stack|(?<!not re)deploy the stack/i,
        );
    expect(SIGN_IN_TEXT.unknown).not.toMatch(/AWS refused/);
    expect(SIGN_IN_TEXT['kodus-address']).toMatch(/Do not deploy the setup again/);
});

it('keeps an honest either-side sentence for a record from before the stage was kept', () => {
    expect(signInText('unknown', 'ServiceUnavailableException')).toMatch(
        /Either Kodus could not create its sign-in token or AWS was unavailable/,
    );
    expect(signInText('unknown', 'ServiceUnavailableException', 'kodus')).toBe(
        SIGN_IN_TEXT.unknown,
    );
    expect(signInText('unknown', 'Error')).toBe(SIGN_IN_TEXT.unknown);
});

it('narrows a token refusal to a closed detail and never keeps the message', () => {
    expect(
        signInDetail(
            'InvalidIdentityToken',
            "Couldn't retrieve verification key from your identity provider",
            'aws',
        ),
    ).toBe('key-fetch-failed');
    expect(
        signInDetail('InvalidIdentityToken', 'Incorrect token audience'),
    ).toBe('audience-mismatch');
    expect(signInDetail('InvalidIdentityToken', 'Token expired')).toBe(
        'token-expired',
    );
    expect(signInDetail('InvalidIdentityToken', 'x')).toBe('other');
    expect(
        signInDetail('InvalidIdentityToken', 'No OpenIDConnect provider found'),
    ).toBe('no-provider-for-issuer');
    expect(signInDetail('AccessDenied', 'x')).toBeUndefined();
    expect(signInDetail('Error', 'x', 'kodus-signer')).toBeUndefined();
});

it('words the check for each detail with the issuer, and drops the stale Test connection wording', () => {
    const issuer = 'https://app.example/api/proxy/api/cloud-identity/c_1';
    expect(
        signInText(
            'token-rejected',
            undefined,
            'aws',
            'key-fetch-failed',
            issuer,
        ),
    ).toBe(
        `AWS could not fetch Kodus's signing keys from ${issuer}. Check that the address is reachable from the internet over HTTPS, then use Test connection.`,
    );
    expect(
        signInText(
            'token-rejected',
            undefined,
            'aws',
            'audience-mismatch',
            issuer,
        ),
    ).toMatch(/different audience/);
    expect(
        signInText('token-rejected', undefined, 'aws', undefined, issuer),
    ).toContain(`whose URL is exactly ${issuer}`);
    for (const text of Object.values(SIGN_IN_TEXT))
        expect(text).not.toMatch(/Test connection shows|what AWS says/);
});

it('tells a refused read from one that failed', () => {
    expect(moduleFailure({ name: 'AccessDeniedException' })).toBe('denied');
    expect(
        moduleFailure({ name: 'X', $metadata: { httpStatusCode: 403 } }),
    ).toBe('denied');
    expect(moduleFailure({ name: 'SocketError' })).toBe('failed');
});

const ISSUER = 'https://app.example/api/proxy/api/cloud-identity/c_1';
const refused = (message: string) =>
    signInDetail('InvalidIdentityTokenException', message, 'aws');

it('names the closed detail of each AWS wording, keeping the confirmed ones', () => {
    // Confirmed in the AWS documentation.
    expect(
        refused(
            "Couldn't retrieve verification key from your identity provider, please reference AssumeRoleWithWebIdentity documentation for requirements",
        ),
    ).toBe('key-fetch-failed');
    // From known AWS wording, not confirmed in the documentation: kept loose.
    expect(refused('Incorrect token audience')).toBe('audience-mismatch');
    expect(
        signInDetail(
            'InvalidIdentityToken',
            'No OpenIDConnect provider found in your account for https://x',
            'aws',
        ),
    ).toBe('no-provider-for-issuer');
    expect(signInDetail('ExpiredTokenException', '', 'aws')).toBeUndefined();
    expect(
        refused(
            "OpenIDConnect provider's HTTPS certificate doesn't match configured thumbprint",
        ),
    ).toBe('thumbprint-mismatch');
    expect(refused('Token issuer is not valid for this provider')).toBe(
        'issuer-mismatch',
    );
    expect(refused('Invalid subject claim in the token')).toBe('claim-invalid');
    expect(refused('The token is malformed')).toBe('token-malformed');
    expect(refused('Something else entirely')).toBe('other');
});

it('only ever answers with a declared detail, and never keeps the message', () => {
    const declared = [
        'no-provider-for-issuer',
        'key-fetch-failed',
        'audience-mismatch',
        'token-expired',
        'thumbprint-mismatch',
        'issuer-mismatch',
        'claim-invalid',
        'token-malformed',
        'other',
    ];
    const words = [
        'key',
        'fetch',
        'retrieve',
        'audience',
        'expired',
        'thumbprint',
        'certificate',
        'match',
        'issuer',
        'iss',
        'invalid',
        'claim',
        'sub',
        'malformed',
        'signature',
        'token',
        'jwt',
        '.',
        ' ',
        'secret-value-42',
    ];
    let seed = 7;
    const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
    for (let i = 0; i < 500; i++) {
        const message = Array.from(
            { length: 1 + (next() % 8) },
            () => words[next() % words.length],
        ).join(next() % 2 ? ' ' : '');
        const detail = refused(message);
        expect(declared).toContain(detail);
        expect(JSON.stringify({ detail })).not.toContain('secret-value-42');
    }
});

it('words each new detail with the issuer, and falls back without one', () => {
    const text = (detail: Parameters<typeof signInText>[3], issuer?: string) =>
        signInText('token-rejected', undefined, 'aws', detail, issuer);
    expect(text('thumbprint-mismatch', ISSUER)).toBe(
        `AWS refused the sign-in because it does not trust the HTTPS certificate of ${ISSUER}, so the account was not read. Open the provider for that address in the AWS console (IAM, Identity providers) and update its thumbprint, or deploy the current stack as an update. In the AWS console, IAM, Identity providers (the list of who may sign in without a key), check there is a provider whose URL is exactly ${ISSUER}. If it differs or is missing, deploy the current stack as an update.`,
    );
    expect(text('issuer-mismatch', ISSUER)).toBe(
        `The token names an address that the provider in your stack does not list. Deploy the current stack as an update so the provider URL is exactly ${ISSUER}.`,
    );
    expect(text('claim-invalid', ISSUER)).toMatch(
        /^AWS refused a claim in the sign-in token \(subject or audience\)\. Deploy the current stack as an update; its role trusts this connection by id\. In the AWS console, IAM, Identity providers/,
    );
    expect(text('token-malformed', ISSUER)).toBe(
        'AWS could not read the sign-in token. This is on the Kodus side; run the scan again, and contact support if it repeats.',
    );
    expect(text('other', ISSUER)).toContain(
        `Most likely cause: your AWS stack trusts the address Kodus had when the stack was created`,
    );
    expect(text(undefined, ISSUER)).toMatch(
        /opens from the internet over HTTPS/,
    );
    for (const d of [
        'thumbprint-mismatch',
        'issuer-mismatch',
        'other',
    ] as const)
        expect(text(d)).toBe(SIGN_IN_TEXT['token-rejected']);
    expect(SIGN_IN_TEXT['token-rejected']).toMatch(/over HTTPS/);
});

it('says tried to sign in on a refusal and signed in only after AWS accepted', () => {
    const role = 'arn:aws:iam::123456789012:role/kodus-x';
    expect(signInLead('token-rejected', ISSUER, role)).toBe(
        `Kodus tried to sign in as ${ISSUER} to ${role}.`,
    );
    expect(signInLead('issuer-changed', undefined, role)).toBe(
        `Kodus tried to sign in to ${role}.`,
    );
    for (const cause of [
        'timeout',
        'read-error',
        'all-modules-denied',
    ] as const)
        expect(signInLead(cause, ISSUER, role)).toBe(
            `Kodus signed in as ${ISSUER} to ${role}.`,
        );
    expect(signInLead('token-rejected', ISSUER, undefined)).toBe('');
});

it('knows an IP-derived dev host', () => {
    for (const h of [
        '52-67-6-207.sslip.io',
        '10.1.2.3',
        'localhost',
        '1-2-3-4.nip.io',
        '[::1]',
        'a.traefik.me',
    ])
        expect(isDerivedDevHost(h)).toBe(true);
    for (const h of ['app.kodus.io', 'sslip.io', 'ip.example.com'])
        expect(isDerivedDevHost(h)).toBe(false);
});

it('names the address once when it did not change', () => {
    const issuer =
        'https://new.example/api/proxy/api/cloud-identity/c_' + 'a'.repeat(32);
    const text = signInReport({
        cause: 'token-rejected',
        error: 'InvalidIdentityTokenException',
        stage: 'aws',
        detail: 'key-fetch-failed',
        signedWith: { issuer, stackIssuer: issuer, roleArn: 'arn:role' },
    });
    expect(text.split(issuer)).toHaveLength(2);
    expect(text).toContain('deploy it again as an update');
});

it('shows both issuers, the change, and the dev host sentence, and invents nothing', () => {
    const a =
        'https://old.example/api/proxy/api/cloud-identity/c_' + 'a'.repeat(32);
    const b =
        'https://new.example/api/proxy/api/cloud-identity/c_' + 'a'.repeat(32);
    const changed = addressNotes(b, a);
    expect(changed).toContain(
        `The last template Kodus gave was for ${a}. Kodus now signs as ${b}. The address changed`,
    );
    const same = addressNotes(a, a);
    expect(same).toContain('Kodus cannot see which address the stack');
    expect(same).not.toMatch(/changed/);
    expect(addressNotes(a, undefined)).toBe('');
    const dev =
        'https://52-67-6-207.sslip.io/api/proxy/api/cloud-identity/c_' +
        'a'.repeat(32);
    expect(addressNotes(dev, undefined)).toBe(
        'This address comes from an IP and changes when the host moves. Use a fixed HTTPS address for the dashboard, then deploy the stack as an update.',
    );
    expect(addressNotes(undefined, a)).toBe('');
});

it('accepts only the issuer shape Kodus puts in a template', () => {
    expect(
        isStackIssuer(
            'https://app.example/api/proxy/api/cloud-identity/c_' +
                'a'.repeat(32),
        ),
    ).toBe(true);
    expect(
        isStackIssuer(
            'http://app.example/api/proxy/api/cloud-identity/c_' +
                'a'.repeat(32),
        ),
    ).toBe(false);
    expect(isStackIssuer('https://evil.example/x')).toBe(false);
    expect(isStackIssuer(42)).toBe(false);
});

describe('the sign-in text puts the cause and one action first', () => {
    // The stored shape of a failed AWS account: detail other, no stackIssuer.
    const issuer = 'https://app.example.test/api/proxy/api/cloud-identity/c_1';
    const role = 'arn:aws:iam::123456789012:role/kodus';
    const stored = {
        cause: 'token-rejected' as const,
        error: 'InvalidIdentityTokenException',
        stage: 'aws' as const,
        signedWith: { issuer, roleArn: role, detail: 'other' as const },
    };

    it('says the provider URL check for detail other, after the cause', () => {
        const text = signInText(
            'token-rejected',
            'InvalidIdentityTokenException',
            'aws',
            'other',
            issuer,
        );
        expect(text).toContain('In the AWS console, IAM, Identity providers');
        expect(text.indexOf('In the AWS console, IAM')).toBeGreaterThan(
            text.indexOf('then use Test connection'),
        );
        expect(text).toContain('aws iam list-open-id-connect-providers');
    });

    it('names the likely cause when the stack issuer was never stored, and invents no address', () => {
        const text = signInReport(stored);
        expect(
            text.startsWith(`Kodus tried to sign in to ${role}. AWS refused`),
        ).toBe(true);
        expect(text).toContain('Most likely cause');
        expect(text).toContain(
            'trusts the address Kodus had when the stack was created',
        );
        expect(text).toContain(
            'Kodus does not have the address the stack was set up for',
        );
        expect(text).not.toContain('The last template Kodus gave was for http');
        const hosts = text.match(/https:\/\/[^\s/]+/g) ?? [];
        expect(new Set(hosts)).toEqual(new Set(['https://app.example.test']));
        expect(text.indexOf('deploy the stack as an update')).toBeLessThan(
            text.indexOf('In the AWS console, IAM'),
        );
    });

    it('names both addresses and the IssuerUrl field when the stack issuer differs', () => {
        const text = signInReport({
            ...stored,
            signedWith: {
                ...stored.signedWith,
                issuer: 'https://new.example',
                stackIssuer: 'https://old.example',
            },
        });
        expect(text).toContain(
            'The last template Kodus gave was for https://old.example. Kodus now signs as https://new.example.',
        );
        expect(text).toContain('IssuerUrl');
        expect(text).not.toContain('Most likely cause');
    });

    it('leads with deploying the latest template when the template names the current address', () => {
        // Kodus records the address when it hands out a template, not when
        // the stack is deployed: it must not read as what AWS trusts.
        const text = signInText(
            'token-rejected',
            undefined,
            'aws',
            'other',
            issuer,
            issuer,
            true,
        );
        expect(text).toContain('cannot see whether it was deployed');
        expect(text).toContain('Deploy the latest template as a stack update');
        expect(text.indexOf('Deploy the latest template')).toBeLessThan(
            text.indexOf('In the AWS console, IAM'),
        );
        expect(text).toContain(
            `Also check that ${issuer} opens from the internet over HTTPS.`,
        );
        expect(text).not.toContain('Stack trusts');
    });

    it('orders cause, provider check, internet check, IP note, error line', () => {
        const ip =
            'https://203.0.113.9.sslip.io/api/proxy/api/cloud-identity/c_1';
        const text = signInReport({
            ...stored,
            signedWith: { ...stored.signedWith, issuer: ip },
        });
        const order = [
            text.indexOf('Most likely cause'),
            text.indexOf('In the AWS console, IAM'),
            text.indexOf('opens from the internet'),
            text.indexOf('comes from an IP'),
            text.indexOf('AWS said: InvalidIdentityTokenException.'),
        ];
        expect(order.every((n) => n >= 0)).toBe(true);
        expect([...order].sort((a, b) => a - b)).toEqual(order);
    });

    it('shows the Terraform note only for detail other and a Terraform role, as unverified', () => {
        const base = [
            'token-rejected',
            undefined,
            'aws',
            'other',
            issuer,
        ] as const;
        expect(signInText(...base, null, false, true)).toContain(
            'Kodus did not check this.',
        );
        expect(signInText(...base, null, false, false)).not.toContain(
            'Terraform',
        );
        expect(
            signInText(
                'token-rejected',
                undefined,
                'aws',
                'thumbprint-mismatch',
                issuer,
                null,
                false,
                true,
            ),
        ).not.toContain('Terraform');
    });

    it('keeps the fixed sentence for a record with no signedWith', () => {
        expect(signInReport({ cause: 'token-rejected' })).toBe(
            SIGN_IN_TEXT['token-rejected'],
        );
    });
});
