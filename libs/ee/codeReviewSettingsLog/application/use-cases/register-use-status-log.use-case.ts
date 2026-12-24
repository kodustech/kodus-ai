import { BadRequestException, Injectable } from '@nestjs/common';

import { ActionType } from '@libs/core/infrastructure/config/types/general/codeReviewSettingsLog.type';

import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AuditLogEvents } from '@libs/ee/codeReviewSettingsLog/events/audit-log.events';

/** What billing sends when a seat's license is assigned or released. An
 *  interface, not a DTO, on `/billing/events/user-status-changed`, so the
 *  whitelisting ValidationPipe does not 400 the callback over a new field. */
export interface UserStatusChangedBody {
    gitId?: string;
    gitTool?: string;
    licenseStatus?: 'active' | 'inactive';
    teamId?: string;
    organizationId?: string;
    editedBy?: { userId?: string; email?: string };
    userName?: string;
}

@Injectable()
export class RegisterUserStatusLogUseCase implements IUseCase {
    constructor(private readonly eventEmitter: EventEmitter2) {}

    public async execute(userStatusDto: UserStatusChangedBody): Promise<void> {
        const organizationId = userStatusDto?.organizationId;
        if (!organizationId || !userStatusDto.gitId) {
            throw new BadRequestException('Missing organizationId or gitId');
        }

        this.eventEmitter.emit(AuditLogEvents.USER_STATUS, {
            organizationAndTeamData: {
                organizationId,
                teamId: userStatusDto.teamId || null,
            },
            userInfo: {
                userId: userStatusDto.editedBy?.userId || '',
                userEmail: userStatusDto.editedBy?.email || '',
            },
            userStatusChanges: [
                {
                    gitId: userStatusDto.gitId,
                    gitTool: userStatusDto.gitTool,
                    userName: userStatusDto.userName,
                    licenseStatus: userStatusDto.licenseStatus === 'active',
                },
            ],
            actionType: ActionType.EDIT,
        });
    }
}
