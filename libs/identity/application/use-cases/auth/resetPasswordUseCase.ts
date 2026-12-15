import {
    BadRequestException,
    Inject,
    Injectable,
    InternalServerErrorException,
    UnauthorizedException,
} from '@nestjs/common';

import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import {
    AUTH_SERVICE_TOKEN,
    IAuthService,
} from '@libs/identity/domain/auth/contracts/auth.service.contracts';
import {
    IUsersService,
    USER_SERVICE_TOKEN,
} from '@libs/identity/domain/user/contracts/user.service.contract';

interface DecodedPayload {
    readonly email: string;
    readonly uuid?: string;
    readonly matchedPasswordHash?: string;
}

import { requireTokenInput } from './auth-email-input';

const AWAITING_CONFIRMATION: readonly string[] = [
    STATUS.PENDING,
    STATUS.PENDING_EMAIL,
];

@Injectable()
export class ResetPasswordUseCase implements IUseCase {
    constructor(
        @Inject(AUTH_SERVICE_TOKEN)
        private readonly authService: IAuthService,
        @Inject(USER_SERVICE_TOKEN)
        private readonly usersService: IUsersService,
    ) {}

    async execute(rawToken: unknown, newPassword: unknown) {
        const token = requireTokenInput(rawToken);
        if (typeof newPassword !== 'string' || newPassword.length === 0) {
            throw new BadRequestException('A new password is required');
        }

        let decode: DecodedPayload;
        try {
            decode = await this.authService.verifyForgotPassToken(token);
        } catch (error) {
            // Only a rejected link is the caller's fault; anything else
            // (the account lookup failing) is ours and surfaces as such.
            if (!(error instanceof UnauthorizedException)) {
                throw error;
            }
            decode = undefined;
        }
        // An invalid or expired link is an error, so the screen does not
        // say the password changed.
        // Keyed by the account id too: an email freed by a deleted account
        // can be signed up again, and the old link must not reach the new
        // account.
        if (!decode?.email || !decode?.uuid) {
            throw new BadRequestException('Invalid or expired reset link');
        }

        try {
            const password = await this.authService.hashPassword(
                newPassword,
                10,
            );
            const filter = decode.matchedPasswordHash
                ? { uuid: decode.uuid, password: decode.matchedPasswordHash }
                : { uuid: decode.uuid, email: decode.email };
            const account = await this.usersService.findOne(filter);
            if (!account) {
                // Another request used this link first.
                throw new BadRequestException('Invalid or expired reset link');
            }
            // The link reached this inbox, and its holder now sets the
            // password: the same proof as confirming the email. An account
            // waiting only on that proof becomes active in the same write, as
            // the confirmation link would have made it; a switched-off one
            // stays off. The write holds only while the status is the one
            // read here, so nothing changed in between is overwritten.
            const updated = await this.usersService.update(
                { ...filter, status: account.status },
                {
                    password,
                    emailVerifiedAt: new Date(),
                    ...(AWAITING_CONFIRMATION.includes(account.status)
                        ? { status: STATUS.ACTIVE }
                        : {}),
                },
            );
            if (!updated) {
                throw new BadRequestException('Invalid or expired reset link');
            }
            const userId = updated.uuid ?? decode.uuid;
            if (userId) {
                await this.authService.revokeSessions(userId);
            }
            return { message: 'Password reset done' };
        } catch (error) {
            if (error instanceof BadRequestException) {
                throw error;
            }
            throw new InternalServerErrorException(
                'Something went wrong while resetting password',
                { cause: error },
            );
        }
    }
}
