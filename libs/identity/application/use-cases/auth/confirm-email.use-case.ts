import { environment } from '@libs/ee/configs/environment';
import { createLogger } from '@libs/core/log/logger';
import {
    EMAIL_PROOF,
    hasEmailProof,
} from '@libs/identity/domain/user/email-proof';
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

import { requirePasswordInput, requireTokenInput } from './auth-email-input';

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

    /**
     * The link proves who reads the inbox, not who chose the account's
     * password, and those can differ. So the person holding the link sets the
     * password here: the proof and the password always come from the same
     * person, and any session opened with the earlier password ends.
     */
    async execute(
        rawToken: unknown,
        rawPassword: unknown,
    ): Promise<{ message: string; email: string }> {
        const token = requireTokenInput(rawToken);
        const password = requirePasswordInput(rawPassword);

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

            // A link used again never changes the password: that is what
            // forgot-password is for.
            // A record that does not say how the address was proven takes
            // this link as its proof (a domain decision asked for it).
            if (
                user.status === STATUS.ACTIVE &&
                hasEmailProof(user, true, {
                    ssoDomainsProven: environment.API_CLOUD_MODE,
                })
            ) {
                return {
                    message: 'Email already confirmed',
                    email: user.email,
                };
            }

            // An ACTIVE account without the proof (a self-hosted password
            // sign-up) gets it here; its status is already right.
            if (
                !AWAITING_CONFIRMATION.includes(user.status) &&
                user.status !== STATUS.ACTIVE
            ) {
                throw new BadRequestException('Invalid or expired token');
            }

            const updated = await this.usersService.update(
                { email: decoded.email, status: user.status },
                {
                    status: STATUS.ACTIVE,
                    emailVerifiedAt: new Date(),
                    emailVerifiedBy: EMAIL_PROOF.EMAIL,
                    password: await this.authService.hashPassword(password, 10),
                },
            );
            if (!updated) {
                // The account changed under the link (switched off, or
                // confirmed by another request).
                throw new BadRequestException('Invalid or expired token');
            }
            await this.authService.revokeSessions(user.uuid);

            return {
                message: 'Email confirmed successfully',
                email: user.email,
            };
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
