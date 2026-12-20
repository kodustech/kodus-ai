import {
    SIGN_IN_TEXT,
    failureCause,
    isTransient,
    signInCause,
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

it('has a sentence for every cause and calls only the five transient ones transient', () => {
    const causes = Object.keys(SIGN_IN_TEXT) as AccountCause[];
    expect(causes.sort()).toEqual(
        [
            'issuer-changed',
            'token-rejected',
            'trust-denied',
            'expired',
            'signer-unavailable',
            'network',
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
            'network',
            'timeout',
            'internal',
        ].sort(),
    );
    expect(failureCause({ name: 'AbortError' })).toBe('timeout');
    expect(failureCause({ name: 'MongoServerError' })).toBe('internal');
    expect(failureCause(new Error('x'))).toBe('read-error');
});
