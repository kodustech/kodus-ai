import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FindOneOptions, Repository } from 'typeorm';

import { mapSimpleModelToEntity } from '@libs/core/infrastructure/repositories/mappers';
import { IAuthRepository } from '@libs/identity/domain/auth/contracts/auth.repository.contracts';
import { AuthEntity } from '@libs/identity/domain/auth/entities/auth.entity';
import { IAuth } from '@libs/identity/domain/auth/interfaces/auth.interface';
import { AuthModel } from './schemas/auth.model';

@Injectable()
export class AuthRepository implements IAuthRepository {
    constructor(
        @InjectRepository(AuthModel)
        private readonly authRepository: Repository<AuthModel>,
    ) {}

    async saveRefreshToken(auth: IAuth): Promise<AuthEntity> {
        const queryBuilder = this.authRepository.createQueryBuilder('auth');

        const authModel = this.authRepository.create(auth);
        const authSelected = await queryBuilder
            .insert()
            .values(authModel)
            .execute();

        if (authSelected?.identifiers[0]?.uuid) {
            const findOneOptions: FindOneOptions<AuthModel> = {
                where: {
                    uuid: authSelected.identifiers[0].uuid,
                },
            };

            const insertedAuth =
                await this.authRepository.findOne(findOneOptions);

            if (insertedAuth) {
                return mapSimpleModelToEntity(insertedAuth, AuthEntity);
            }
        }

        return undefined;
    }

    /**
     * Exchanges the token for its successor: true only for the one request
     * that turned it, so two renewals of the same token cannot both pass.
     */
    async spendRefreshToken(uuid: string): Promise<boolean> {
        if (!uuid) return false;

        const result = await this.authRepository.update(
            { uuid, used: false },
            { used: true, rotatedAt: new Date() },
        );

        return (result.affected ?? 0) > 0;
    }

    /** Ends one session. The row keeps no renewal time: it was not exchanged. */
    async endRefreshToken(uuid: string): Promise<void> {
        if (!uuid) return;

        await this.authRepository.update({ uuid, used: false }, { used: true });
    }

    async findRefreshToken(auth: Partial<IAuth>): Promise<AuthModel> {
        const findOneOptions: FindOneOptions<AuthModel> = {
            where: {
                ...auth,
                user: { uuid: auth.uuid },
            },
        };

        const authSelected = await this.authRepository.findOne(findOneOptions);

        if (authSelected) {
            return authSelected;
        }

        return undefined;
    }

    async revokeAllForUser(userId: string): Promise<void> {
        if (!userId) return;

        // Live rows end, and rows a renewal had exchanged forget when: after
        // this, none of the account's earlier tokens reads as a replay.
        await this.authRepository
            .createQueryBuilder()
            .update(AuthModel)
            .set({ used: true, rotatedAt: null })
            .where(
                '"userUuid" = :userId AND ("used" = false OR "rotatedAt" IS NOT NULL)',
                { userId },
            )
            .execute();
    }

    async deactivateRefreshToken(auth: Partial<IAuth>): Promise<void> {
        if (!auth?.uuid) return undefined;

        const findOneOptions: FindOneOptions<AuthModel> = {
            where: {
                ...auth,
                user: { uuid: auth.uuid },
            },
        };

        const authSelected = await this.authRepository.findOne(findOneOptions);

        if (authSelected) {
            await this.authRepository.update(
                {
                    user: {
                        uuid: authSelected.user.uuid,
                    },
                },
                {
                    refreshToken: authSelected.refreshToken,
                },
            );
        }
    }
}
