import { environment } from '@libs/ee/configs/environment';
import { hasEmailProof } from '@libs/identity/domain/user/email-proof';
import { createLogger } from '@libs/core/log/logger';
import { Inject, Injectable } from '@nestjs/common';

import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import {
    AUTH_SERVICE_TOKEN,
    IAuthService,
} from '@libs/identity/domain/auth/contracts/auth.service.contracts';
import {
    IUsersService,
    USER_SERVICE_TOKEN,
} from '@libs/identity/domain/user/contracts/user.service.contract';
import { NotificationService } from '@libs/notifications/application/notification.service';
import { NotificationEvent } from '@libs/notifications/domain/catalog/events';
import { isEmailDeliveryConfigured } from '@libs/notifications/infrastructure/adapters/email-providers/email-delivery';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';

import { requireEmailInput } from './auth-email-input';

// Same answer for every email.
const EMAIL_SENT = {
    message: 'Email sent successfully',
    emailDeliveryConfigured: true,
};
// An install without email says so, for every address alike.
const NO_EMAIL_DELIVERY = {
    message: 'Email is not set up on this install, so no link was sent.',
    emailDeliveryConfigured: false,
};

// Only accounts waiting on this confirmation get the link, and ACTIVE ones
// that never proved their email (a self-hosted password sign-up); an
// account an admin switched off (INACTIVE) or removed stays that way.
const AWAITING_CONFIRMATION: readonly string[] = [
    STATUS.PENDING,
    STATUS.PENDING_EMAIL,
];

@Injectable()
export class ResendEmailUseCase implements IUseCase {
    private readonly logger = createLogger(ResendEmailUseCase.name);
    constructor(
        @Inject(AUTH_SERVICE_TOKEN)
        private readonly authService: IAuthService,
        @Inject(USER_SERVICE_TOKEN)
        private readonly usersService: IUsersService,
        private readonly notificationService: NotificationService,
    ) {}

    async execute(
        rawEmail: unknown,
    ): Promise<{ message: string; emailDeliveryConfigured: boolean }> {
        const email = requireEmailInput(rawEmail);
        if (!isEmailDeliveryConfigured()) {
            return NO_EMAIL_DELIVERY;
        }

        try {
            const user = await this.usersService.findOne({
                email,
            });

            // Includes an account verified before the way it was proven was
            // recorded: a domain decision asks it to prove the address again.
            const unproven =
                user?.status === STATUS.ACTIVE &&
                !hasEmailProof(user, true, {
                    ssoDomainsProven: environment.API_CLOUD_MODE,
                });
            if (
                !user ||
                (!AWAITING_CONFIRMATION.includes(user.status) && !unproven)
            ) {
                return EMAIL_SENT;
            }

            const token = await this.authService.createEmailToken(
                user.uuid,
                user.email,
            );

            await this.notificationService.emit({
                event: NotificationEvent.AUTH_EMAIL_CONFIRMATION,
                payload: {
                    token,
                    email: user.email,
                    organizationName: user.organization.name,
                    organizationAndTeamData: {
                        organizationId: user.organization.uuid,
                    },
                },
                organizationId: user.organization.uuid,
                recipients: { kind: 'user', userId: user.uuid },
            });
        } catch (error) {
            this.logger.error({
                message:
                    'Something went wrong while resending the confirmation email',
                context: ResendEmailUseCase.name,
                error,
            });
        }

        return EMAIL_SENT;
    }
}
