import {
    SIGN_IN_TEXT,
    failureCause,
    isTransient,
    signInCause,
    signInText,
    signInDetail,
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
            'unknown',
            'timeout',
            'cancelled',
            'internal',
            'read-error',
            'all-modules-denied',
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
    expect(SIGN_IN_TEXT['kodus-address']).toMatch(/Do not redeploy the stack/);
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
        signInText('token-rejected', undefined, 'aws', 'other', issuer),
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
