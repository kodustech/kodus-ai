import { randomBytes } from 'crypto';
import { EMAIL_PROOF } from '@libs/identity/domain/user/email-proof';

import {
    BadRequestException,
    ForbiddenException,
    Inject,
    Injectable,
    UnauthorizedException,
} from '@nestjs/common';

import { AuthProvider } from '@libs/core/domain/enums/auth-provider.enum';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import {
    AUTH_SERVICE_TOKEN,
    IAuthService,
} from '@libs/identity/domain/auth/contracts/auth.service.contracts';
import { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import {
    IUsersService,
    USER_SERVICE_TOKEN,
} from '@libs/identity/domain/user/contracts/user.service.contract';
import { statusCanSignIn } from '@libs/identity/domain/user/user-status-access';
import { TelemetryService } from '@libs/telemetry/application/services/telemetry.service';

import { DISPOSABLE_EMAIL_ERROR_KEY, SignUpUseCase } from './signup.use-case';

@Injectable()
export class OAuthLoginUseCase implements IUseCase {
    constructor(
        @Inject(AUTH_SERVICE_TOKEN)
        private readonly authService: IAuthService,
        private readonly signUpUseCase: SignUpUseCase,
        private readonly telemetry: TelemetryService,
        @Inject(USER_SERVICE_TOKEN)
        private readonly usersService: IUsersService,
    ) {}

    async execute(
        name: string,
        email: string,
        providerRefreshToken: string,
        authProvider: AuthProvider,
        firstTouch?: Record<string, unknown>,
    ) {
        try {
            // Authenticate the caller against the OAuth provider itself: the
            // access token must belong to the claimed account. The identity we
            // trust is the email the provider returns — NOT the `email` in the
            // request body, which an unauthenticated caller fully controls.
            const verified = await this.authService.verifyOAuthProviderEmail(
                authProvider,
                providerRefreshToken,
            );
            const verifiedEmail = verified.email;

            let user = await this.authService.validateUser({
                email: verifiedEmail,
            });

            if (!user) {
                user = await this.signUpUseCase.execute(
                    {
                        email: verifiedEmail,
                        name: verified.name || name,
                        password: randomBytes(32)
                            .toString('base64')
                            .slice(0, 32),
                        firstTouch,
                    },
                    { emailProven: verified.emailVerified },
                );
            } else if (!verified.emailVerified) {
                // Only a provider that vouches for the address signs in to an
                // account that already exists with it.
                throw new UnauthorizedException('api.users.unauthorized');
            } else if (!statusCanSignIn(user.status)) {
                // A switched-off account is refused before anything about it
                // changes.
                throw new UnauthorizedException('api.users.unauthorized');
            } else if (!user.emailVerifiedAt) {
                // First proof of an account created with a password: whoever
                // set that password never proved the address, so it is
                // replaced and the account's sessions end. The owner can set
                // a password again through forgot-password. An account
                // waiting on the proof is let in.
                const awaiting =
                    user.status === STATUS.PENDING ||
                    user.status === STATUS.PENDING_EMAIL;
                const updated = await this.usersService.update(
                    { uuid: user.uuid, status: user.status },
                    {
                        status: awaiting ? STATUS.ACTIVE : user.status,
                        emailVerifiedAt: new Date(),
                        emailVerifiedBy: EMAIL_PROOF.OAUTH,
                        password: await this.authService.hashPassword(
                            randomBytes(32).toString('base64'),
                            10,
                        ),
                    },
                );
                // The session is issued from the stored row, so it carries
                // the new status only when the write landed. The account is
                // a UserEntity whose fields are getters: it is read again,
                // never spread.
                if (updated) {
                    await this.authService.revokeSessions(user.uuid);
                    user = await this.authService.validateUser({
                        email: verifiedEmail,
                    });
                }
            }

            const { accessToken, refreshToken } = await this.authService.login(
                user as IUser,
                authProvider,
            );

            void this.telemetry.userLoggedIn({
                userId: user.uuid,
                organizationId: user.organization?.uuid,
                method: 'oauth',
                provider: authProvider,
            });

            return { accessToken, refreshToken };
        } catch (error) {
            // The web sends the user back with the reason: a disposable
            // address, or an invite-only instance refusing the account. Any
            // other failure stays an opaque 401.
            if (
                isDisposableEmailRefusal(error) ||
                error instanceof ForbiddenException
            ) {
                throw error;
            }
            throw new UnauthorizedException('api.users.unauthorized');
        }
    }
}

function isDisposableEmailRefusal(error: unknown): boolean {
    if (!(error instanceof BadRequestException)) {
        return false;
    }
    const body = error.getResponse();
    return (
        typeof body === 'object' &&
        body !== null &&
        (body as { error_key?: unknown }).error_key ===
            DISPOSABLE_EMAIL_ERROR_KEY
    );
}
