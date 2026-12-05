import {
    Inject,
    Injectable,
    NotFoundException,
    Optional,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { createLogger } from '@libs/core/log/logger';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';
import { deletionConflict } from '@libs/data-deletion/domain/deletion-conflict';
import {
    IUserDataScrubber,
    USER_DATA_SCRUBBER_TOKEN,
} from '@libs/data-deletion/domain/contracts/user-data-scrubber.contract';
import { eraseUserRows } from '@libs/data-deletion/infrastructure/postgres/erase-user-rows';

export type EraseUserReason = 'self' | 'member_removal';

export interface EraseUserInput {
    userId: string;
    organizationId: string;
    reason: EraseUserReason;
}

export const ERASE_USER_OPTIONS = Symbol.for('EraseUserOptions');

export interface EraseUserOptions {
    /** Delay before each scrub retry; tests pass 0. */
    retryDelayMs?: number;
}

const SCRUB_ATTEMPTS = 3;

interface LockedUser {
    uuid: string;
    email: string;
    role: Role;
    status: STATUS;
}

/**
 * Erases one user of an organization: account deletion and member removal
 * both end here.
 *
 * The owner rules are checked inside the erasing transaction, with the
 * organization's active owners locked, so two owners leaving at once cannot
 * both pass:
 *   - an active owner cannot go while other active users would be left
 *     with no active owner (`SOLE_OWNER`);
 *   - a user deleting their own account cannot be the last active member,
 *     who deletes the workspace instead (`LAST_MEMBER`).
 */
@Injectable()
export class EraseUserUseCase {
    private readonly logger = createLogger(EraseUserUseCase.name);

    private readonly options: EraseUserOptions;

    constructor(
        @InjectDataSource()
        private readonly dataSource: DataSource,
        @Inject(USER_DATA_SCRUBBER_TOKEN)
        private readonly scrubber: IUserDataScrubber,
        @Optional()
        @Inject(ERASE_USER_OPTIONS)
        options?: EraseUserOptions,
    ) {
        this.options = options ?? {};
    }

    async execute(input: EraseUserInput): Promise<void> {
        const { userId, organizationId, reason } = input;

        const erased = await this.dataSource.transaction(async (manager) => {
            // Owners first, in a fixed order, then the target: every eraser
            // takes the locks in the same order.
            const owners: { uuid: string }[] = await manager.query(
                `SELECT uuid FROM users
                  WHERE organization_id = $1 AND role = $2 AND status = $3
                  ORDER BY uuid
                  FOR UPDATE`,
                [organizationId, Role.OWNER, STATUS.ACTIVE],
            );
            const [target]: LockedUser[] = await manager.query(
                `SELECT uuid, email, role, status FROM users
                  WHERE uuid = $1 AND organization_id = $2
                  FOR UPDATE`,
                [userId, organizationId],
            );
            if (!target) {
                throw new NotFoundException('api.users.not_found');
            }

            const [{ others }] = await manager.query(
                `SELECT count(*)::int AS others FROM users
                  WHERE organization_id = $1 AND status = $2 AND uuid <> $3`,
                [organizationId, STATUS.ACTIVE, userId],
            );

            if (reason === 'self' && others === 0) {
                throw deletionConflict('LAST_MEMBER');
            }

            const isActiveOwner =
                target.role === Role.OWNER && target.status === STATUS.ACTIVE;
            const ownersLeft = owners.filter((o) => o.uuid !== userId).length;
            if (isActiveOwner && ownersLeft === 0 && others > 0) {
                throw deletionConflict('SOLE_OWNER');
            }

            await eraseUserRows(manager, {
                userId,
                email: target.email,
                organizationId,
            });
            return target;
        });

        this.logger.log({
            message: 'User erased',
            context: EraseUserUseCase.name,
            metadata: { userId, organizationId, reason },
        });

        await this.scrub({ userId, email: erased.email, organizationId });
    }

    /**
     * The account is already gone when this runs, so a failure here never
     * fails the call: it is retried, then left to operators through the
     * error log, which names the user id and never the email.
     */
    private async scrub(user: {
        userId: string;
        email: string;
        organizationId: string;
    }): Promise<void> {
        const delayMs = this.options?.retryDelayMs ?? 2_000;
        for (let attempt = 1; attempt <= SCRUB_ATTEMPTS; attempt++) {
            try {
                await this.scrubber.scrubUser(user);
                return;
            } catch (error) {
                if (attempt === SCRUB_ATTEMPTS) {
                    this.logger.error({
                        message:
                            'Erased user left traces after every scrub attempt',
                        context: EraseUserUseCase.name,
                        error,
                        metadata: {
                            userId: user.userId,
                            organizationId: user.organizationId,
                            attempts: attempt,
                        },
                    });
                    return;
                }
                await new Promise((resolve) =>
                    setTimeout(resolve, delayMs * attempt),
                );
            }
        }
    }
}
