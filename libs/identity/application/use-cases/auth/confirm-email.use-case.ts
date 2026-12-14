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

interface DecodedPayload {
    readonly uuid?: string;
    readonly email: string;
}

const UNCONFIRMED_STATUSES: readonly STATUS[] = [
    STATUS.PENDING,
    STATUS.PENDING_EMAIL,
];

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
            if (!decoded?.email) {
                throw new UnauthorizedException(
                    'Token does not contain user email',
                );
            }

            const user = await this.usersService.findOne({
                email: decoded.email,
            });

            if (!user || (decoded.uuid && decoded.uuid !== user.uuid)) {
                throw new UnauthorizedException('User not found');
            }

            await this.usersService.markEmailVerified(user.uuid, user.email);

            if (UNCONFIRMED_STATUSES.includes(user.status)) {
                await this.usersService.update(
                    { uuid: user.uuid },
                    { status: STATUS.ACTIVE },
                );
            }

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
