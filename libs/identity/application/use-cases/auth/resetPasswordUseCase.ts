import {
    Inject,
    Injectable,
    InternalServerErrorException,
    UnauthorizedException,
} from '@nestjs/common';

import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import {
    AUTH_SERVICE_TOKEN,
    IAuthService,
} from '@libs/identity/domain/auth/contracts/auth.service.contracts';
import {
    IUsersService,
    USER_SERVICE_TOKEN,
} from '@libs/identity/domain/user/contracts/user.service.contract';

/** Issued by `AuthService.createForgotPassToken` for one account. */
interface DecodedPayload {
    readonly uuid?: string;
    readonly email?: string;
}

@Injectable()
export class ResetPasswordUseCase implements IUseCase {
    constructor(
        @Inject(AUTH_SERVICE_TOKEN)
        private readonly authService: IAuthService,
        @Inject(USER_SERVICE_TOKEN)
        private readonly usersService: IUsersService,
    ) {}

    async execute(token: string, newPassword: string) {
        try {
            const decode: DecodedPayload =
                await this.authService.verifyForgotPassToken(token);
            // Keyed by the account id too: an email freed by a deleted
            // account can be signed up again, and the old link must not
            // reach the new account.
            if (!decode?.email || !decode?.uuid) {
                throw new UnauthorizedException(
                    'Token does not identify a user',
                );
            }
            const password = await this.authService.hashPassword(
                newPassword,
                10,
            );
            const updated = await this.usersService.update(
                { uuid: decode.uuid, email: decode.email },
                { password },
            );
            if (!updated) {
                throw new UnauthorizedException('User not found');
            }
            return { message: 'Password reset done' };
        } catch {
            return new InternalServerErrorException(
                'Something went wrong while resetting password',
            );
        }
    }
}
