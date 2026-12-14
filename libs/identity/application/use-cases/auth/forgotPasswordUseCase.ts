import { createLogger } from '@libs/core/log/logger';
import { Inject, Injectable } from '@nestjs/common';

import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import {
    AUTH_SERVICE_TOKEN,
    IAuthService,
} from '@libs/identity/domain/auth/contracts/auth.service.contracts';
import { NotificationService } from '@libs/notifications/application/notification.service';
import { NotificationEvent } from '@libs/notifications/domain/catalog/events';
import { isEmailDeliveryConfigured } from '@libs/notifications/infrastructure/adapters/email-providers/email-delivery';

import { requireEmailInput } from './auth-email-input';

// Same answer whether or not the email has an account.
const RESET_LINK_SENT = {
    message: 'Reset link sent.',
    emailDeliveryConfigured: true,
};
// An install without email says so, for every address alike.
const NO_EMAIL_DELIVERY = {
    message: 'Email is not set up on this install, so no link was sent.',
    emailDeliveryConfigured: false,
};

@Injectable()
export class ForgotPasswordUseCase implements IUseCase {
    private readonly logger = createLogger(ForgotPasswordUseCase.name);
    constructor(
        @Inject(AUTH_SERVICE_TOKEN)
        private readonly authService: IAuthService,
        private readonly notificationService: NotificationService,
    ) {}

    async execute(rawEmail: unknown) {
        const email = requireEmailInput(rawEmail);
        if (!isEmailDeliveryConfigured()) {
            return NO_EMAIL_DELIVERY;
        }

        try {
            const user = await this.authService.validateUser({ email });
            if (!user) {
                return RESET_LINK_SENT;
            }
            const token = await this.authService.createForgotPassToken(
                user.uuid,
                email,
            );
            await this.notificationService.emit({
                event: NotificationEvent.AUTH_FORGOT_PASSWORD,
                payload: {
                    email: user.email,
                    name: user.organization.name,
                    token,
                },
                organizationId: user.organization.uuid,
                recipients: { kind: 'user', userId: user.uuid },
            });
        } catch (error) {
            this.logger.error({
                message: 'Failed to send the password reset link',
                context: ForgotPasswordUseCase.name,
                error,
            });
        }

        return RESET_LINK_SENT;
    }
}
