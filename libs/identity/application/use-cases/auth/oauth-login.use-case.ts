import { randomBytes } from 'crypto';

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
            } else if (verified.emailVerified && !user.emailVerifiedAt) {
                // The provider proved the address: an account waiting on that
                // proof is let in. A switched-off account stays off.
                const awaiting =
                    user.status === STATUS.PENDING ||
                    user.status === STATUS.PENDING_EMAIL;
                const proof = {
                    status: awaiting ? STATUS.ACTIVE : user.status,
                    emailVerifiedAt: new Date(),
                };
                const updated = await this.usersService.update(
                    { uuid: user.uuid, status: user.status },
                    proof,
                );
                // The session is issued from this object: it carries the new
                // status only when the write landed.
                if (updated) {
                    user = { ...user, ...proof };
                }
            }

            const { accessToken, refreshToken } = await this.authService.login(
                user as IUser,
                authProvider,
                {
                    refreshToken: providerRefreshToken,
                },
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
