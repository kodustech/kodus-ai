import { createLogger } from '@libs/core/log/logger';
import {
    Inject,
    Injectable,
    UnauthorizedException,
    InternalServerErrorException,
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

/** Issued by `AuthService.createEmailToken` for one account. */
interface DecodedPayload {
    readonly uuid?: string;
    readonly email?: string;
}

@Injectable()
export class ConfirmEmailUseCase implements IUseCase {
    private readonly logger = createLogger(ConfirmEmailUseCase.name);
    constructor(
        @Inject(AUTH_SERVICE_TOKEN)
        private readonly authService: IAuthService,
        @Inject(USER_SERVICE_TOKEN)
        private readonly usersService: IUsersService,
    ) {}

    async execute(token: string): Promise<{ message: string }> {
        try {
            const decoded: DecodedPayload =
                await this.authService.verifyEmailToken(token);
            // Keyed by the account id too: an email freed by a deleted
            // account can be signed up again, and the old link must not
            // reach the new account.
            if (!decoded?.email || !decoded?.uuid) {
                throw new UnauthorizedException(
                    'Token does not identify a user',
                );
            }
            const account = { uuid: decoded.uuid, email: decoded.email };

            const user = await this.usersService.findOne(account);

            if (!user) {
                throw new UnauthorizedException('User not found');
            }

            if (user.status === STATUS.ACTIVE) {
                return { message: 'Email already confirmed' };
            }

            await this.usersService.update(account, { status: STATUS.ACTIVE });

            return { message: 'Email confirmed successfully' };
        } catch (error) {
            this.logger.error({
                message: 'Something went wrong while confirming email',
                context: ConfirmEmailUseCase.name,
                error,
            });
            throw new InternalServerErrorException(
                'Something went wrong while confirming email',
            );
        }
    }
}
