import { UnauthorizedException } from '@nestjs/common';

import {
    mapSSOError,
    SSOLoginRejectedError,
    SSOLoginRejection,
} from './sso-error.util';

describe('mapSSOError', () => {
    it.each([
        [
            SSOLoginRejection.EMAIL_DOMAIN_NOT_ALLOWED,
            'sso-email-domain-not-allowed',
        ],
        [
            SSOLoginRejection.ACCOUNT_OTHER_ORGANIZATION,
            'sso-account-other-organization',
        ],
        // The sign-in page's own wording for these, not the SSO-setup one.
        [SSOLoginRejection.ACCOUNT_INACTIVE, 'inactive'],
        [SSOLoginRejection.ACCOUNT_REMOVED, 'removed'],
    ])('maps the %s rejection by its code', (rejection, reasonCode) => {
        expect(
            mapSSOError(new SSOLoginRejectedError(rejection, 'any text')),
        ).toMatchObject({ reasonCode, failureCode: rejection });
    });

    it('does not read a rejection out of another error’s message', () => {
        const mapped = mapSSOError(
            new UnauthorizedException(
                'upstream said: SSO account belongs to another organization',
            ),
        );

        expect(mapped.failureCode).not.toBe(
            SSOLoginRejection.ACCOUNT_OTHER_ORGANIZATION,
        );
    });
});
