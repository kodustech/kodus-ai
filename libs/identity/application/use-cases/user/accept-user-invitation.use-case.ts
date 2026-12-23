import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { EMAIL_PROOF } from '@libs/identity/domain/user/email-proof';

import { CreateProfileUseCase } from '../profile/create.use-case';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { CryptoService } from '@libs/core/crypto/crypto.service';
import {
    IUsersService,
    USER_SERVICE_TOKEN,
} from '@libs/identity/domain/user/contracts/user.service.contract';
import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import { environment } from '@libs/ee/configs/environment';
import { AcceptUserInvitationDto } from '@libs/identity/dtos/accept-user-invitation.dto';
import { isEmailDeliveryConfigured } from '@libs/notifications/infrastructure/adapters/email-providers/email-delivery';
import { TelemetryService } from '@libs/telemetry/application/services/telemetry.service';
import {
    IProfileService,
    PROFILE_SERVICE_TOKEN,
} from '@libs/identity/domain/profile/contracts/profile.service.contract';

import {
    isInvitedEmail,
    openInvitation,
} from '@libs/identity/domain/user/invitation-token';

@Injectable()
export class AcceptUserInvitationUseCase implements IUseCase {
    constructor(
        @Inject(USER_SERVICE_TOKEN)
        private readonly usersService: IUsersService,

        private readonly cryptoService: CryptoService,

        private readonly createProfileUseCase: CreateProfileUseCase,
        private readonly telemetry: TelemetryService,

        @Inject(PROFILE_SERVICE_TOKEN)
        private readonly profileService: IProfileService,
    ) {}
    public async execute(user: AcceptUserInvitationDto): Promise<any> {
        // This route is public. The sealed invitation names the account, and
        // it may only finish an invitation that is still open: a PENDING user
        // created by an invite, with the email it was sent to, who has no
        // profile yet (the profile is created below, and self sign-ups create
        // one at sign-up). Anything else would let anyone set the password
        // of any account.
        const invitation = openInvitation(user?.token);
        const invited = invitation
            ? await this.usersService.findOne({
                  uuid: invitation.userId,
                  status: STATUS.PENDING,
              })
            : null;
        const alreadyAccepted =
            invited &&
            (await this.profileService.findOne({
                user: { uuid: invitation.userId },
            }));
        if (
            !invited ||
            !isInvitedEmail(invitation, invited.email) ||
            alreadyAccepted
        ) {
            throw new NotFoundException('User could not be found');
        }
        const uuid = invitation.userId;
        // Only the token the invitation email carried proves the address. The
        // admin can copy a link for any address and accept it, so that one
        // leaves the address unproven, except on an install that cannot send
        // email: there the copied link is the only way in, and an unproven
        // address could never be proven later.
        const proven =
            invitation.mailed ||
            !(environment.API_CLOUD_MODE || isEmailDeliveryConfigured());

        const userUpdated = await this.usersService.update(
            {
                uuid,
                status: STATUS.PENDING,
            },
            {
                status: STATUS.ACTIVE,
                ...(proven
                    ? {
                          emailVerifiedAt: new Date(),
                          emailVerifiedBy: EMAIL_PROOF.INVITATION,
                      }
                    : {}),
                password: await this.cryptoService.hashPassword(
                    user.password,
                    10,
                ),
            },
        );

        if (!userUpdated) {
            throw new NotFoundException('User could not be found');
        }

        await this.createProfileUseCase.execute({
            user: { uuid },
            name: user.name,
            phone: user?.phone,
        });

        if (userUpdated.email) {
            void this.telemetry.userInvitationAccepted({
                userId: uuid,
                email: userUpdated.email,
                name: user.name,
                organizationId: userUpdated.organization?.uuid,
            });
        }

        // The caller is not signed in: it gets who was activated, never the
        // stored account.
        return { uuid, email: userUpdated.email };
    }
}
