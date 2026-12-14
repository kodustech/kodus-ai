import { createLogger } from '@libs/core/log/logger';
import {
    BadRequestException,
    HttpException,
    Inject,
    Injectable,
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

import { requireTokenInput } from './auth-email-input';

// The link confirms an email that is waiting on it. It never revives an
// account an admin switched off (INACTIVE) or removed.
const AWAITING_CONFIRMATION: readonly string[] = [
    STATUS.PENDING,
    STATUS.PENDING_EMAIL,
];

interface DecodedPayload {
    readonly email: string;
    readonly uuid?: string;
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

    async execute(rawToken: unknown): Promise<{ message: string }> {
        const token = requireTokenInput(rawToken);

        try {
            let decoded: DecodedPayload;
            try {
                decoded = await this.authService.verifyEmailToken(token);
            } catch {
                throw new BadRequestException('Invalid or expired token');
            }
            if (!decoded?.email) {
                throw new BadRequestException('Invalid or expired token');
            }

            const user = await this.usersService.findOne({
                email: decoded.email,
            });

            if (!user || (decoded.uuid && decoded.uuid !== user.uuid)) {
                throw new BadRequestException('Invalid or expired token');
            }

            if (user.status === STATUS.ACTIVE && user.emailVerifiedAt) {
                return { message: 'Email already confirmed' };
            }

            // An ACTIVE account without the proof (a self-hosted password
            // sign-up) gets it here; its status is already right.
            if (
                !AWAITING_CONFIRMATION.includes(user.status) &&
                user.status !== STATUS.ACTIVE
            ) {
                throw new BadRequestException('Invalid or expired token');
            }

            await this.usersService.update(
                { email: decoded.email, status: user.status },
                { status: STATUS.ACTIVE, emailVerifiedAt: new Date() },
            );

            return { message: 'Email confirmed successfully' };
        } catch (error) {
            if (error instanceof HttpException) {
                throw error;
            }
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
