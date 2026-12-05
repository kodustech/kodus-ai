import { Injectable } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';

import { ActionType } from '@libs/core/infrastructure/config/types/general/codeReviewSettingsLog.type';
import { createLogger } from '@libs/core/log/logger';
import { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import { AuditLogEvents } from '@libs/ee/codeReviewSettingsLog/events/audit-log.events';
import type { UserDeleteLogParams } from '@libs/ee/codeReviewSettingsLog/infrastructure/adapters/services/userManagementLog.handler';
import { deletionConflict } from '@libs/data-deletion/domain/deletion-conflict';
import { DELETED_USER_LABEL } from '@libs/data-deletion/domain/deleted-user-label';

import { EraseUserUseCase } from './erase-user.use-case';

export interface DeleteOwnAccountInput {
    confirmationEmail: string;
}

const normalize = (email: string | undefined) =>
    (email ?? '').trim().toLowerCase();

/**
 * `DELETE /user/me`: the signed-in user deletes their own account. The
 * workspace and its data stay. Typing the account's email confirms it.
 */
@Injectable()
export class DeleteOwnAccountUseCase {
    private readonly logger = createLogger(DeleteOwnAccountUseCase.name);

    constructor(
        private readonly eraseUser: EraseUserUseCase,
        private readonly events: EventEmitter2,
    ) {}

    async execute(
        user: Partial<IUser>,
        input: DeleteOwnAccountInput,
    ): Promise<void> {
        const organizationId = user.organization?.uuid;

        if (
            !organizationId ||
            !user.email ||
            normalize(input?.confirmationEmail) !== normalize(user.email)
        ) {
            this.logger.warn({
                message: 'Account deletion refused',
                context: DeleteOwnAccountUseCase.name,
                metadata: {
                    userId: user.uuid,
                    organizationId,
                    code: 'CONFIRMATION_MISMATCH',
                },
            });
            throw deletionConflict('CONFIRMATION_MISMATCH');
        }

        await this.eraseUser.execute({
            userId: user.uuid,
            organizationId,
            reason: 'self',
        });

        const audit: UserDeleteLogParams = {
            organizationAndTeamData: { organizationId },
            userInfo: { userId: user.uuid, userEmail: DELETED_USER_LABEL },
            actionType: ActionType.DELETE,
            deletedUserId: user.uuid,
        };
        this.events.emit(AuditLogEvents.USER_DELETE, audit);
    }
}
