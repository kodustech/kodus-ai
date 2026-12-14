import {
    BadRequestException,
    Inject,
    Injectable,
    InternalServerErrorException,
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

interface DecodedPayload {
    readonly email: string;
}

import { requireTokenInput } from './auth-email-input';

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
        } catch {
            decode = undefined;
        }
        // An invalid or expired link is an error, so the screen does not
        // say the password changed.
        if (!decode?.email) {
            throw new BadRequestException('Invalid or expired reset link');
        }

        try {
            const password = await this.authService.hashPassword(
                newPassword,
                10,
            );
            await this.usersService.update(
                { email: decode.email },
                { password },
            );
            return { message: 'Password reset done' };
        } catch (error) {
            throw new InternalServerErrorException(
                'Something went wrong while resetting password',
                { cause: error },
            );
        }
    }
}
