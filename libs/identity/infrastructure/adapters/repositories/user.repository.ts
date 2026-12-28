import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
    DataSource,
    FindManyOptions,
    FindOneOptions,
    In,
    Repository,
} from 'typeorm';

import { UserModel } from './schemas/user.model';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';
import { IUserRepository } from '@libs/identity/domain/user/contracts/user.repository.contract';
import { UserEntity } from '@libs/identity/domain/user/entities/user.entity';
import { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import { mapSimpleModelToEntity } from '@libs/core/infrastructure/repositories/mappers';
import { createLogger } from '@libs/core/log/logger';

// A failure is reported through the logger, which keeps a statement's
// bound values and a request's headers out of the output.
const failureLogger = createLogger('UserDatabaseRepository');

@Injectable()
export class UserDatabaseRepository implements IUserRepository {
    constructor(
        @InjectRepository(UserModel)
        private readonly userRepository: Repository<UserModel>,
        private readonly dataSource: DataSource,
    ) {}
    async find(
        filter: Partial<IUser>,
        statusArray?: STATUS[],
    ): Promise<UserEntity[]> {
        const { organization, ...otherFilterAttributes } = filter;

        const whereCondition: any = {
            ...otherFilterAttributes,
            role: filter.role ? filter.role : undefined,
            teamMember: filter.teamMember
                ? (filter.teamMember as any)
                : undefined,
        };

        // Remove undefined values
        Object.keys(whereCondition).forEach((key) => {
            if (whereCondition[key] === undefined) {
                delete whereCondition[key];
            }
        });

        // Add status to the whereCondition
        if (statusArray && statusArray.length > 0) {
            whereCondition.status = In(statusArray);
        }

        // Handle organization filters
        if (organization) {
            whereCondition.organization = {};
            if (organization.name) {
                whereCondition.organization.name = organization.name;
            }
            if (organization.uuid) {
                whereCondition.organization.uuid = organization.uuid;
            }
        }

        const findOptions: FindManyOptions<UserModel> = {
            where: whereCondition,
            relations: {
                organization: true,
                teamMember: {
                    organization: true,
                    team: true,
                },
                permissions: true,
            },
        };

        const userModel = await this.userRepository.find(findOptions);

        return userModel.map((user) =>
            mapSimpleModelToEntity(user, UserEntity),
        );
    }

    async findOne(filter: Partial<IUser>): Promise<UserEntity | undefined> {
        const { organization, status, ...otherFilterAttributes } = filter;

        const whereCondition: any = {};

        Object.keys(otherFilterAttributes).forEach((key) => {
            if (otherFilterAttributes[key] !== undefined) {
                whereCondition[key] = otherFilterAttributes[key];
            }
        });

        // Adds support for status array
        if (status) {
            whereCondition.status = Array.isArray(status) ? In(status) : status;
        }

        if (filter.role) {
            whereCondition.role = filter.role;
        }
        if (filter.teamMember) {
            whereCondition.teamMember = filter.teamMember;
        }

        if (organization) {
            whereCondition.organization = {};
            if (organization.name) {
                whereCondition.organization.name = organization.name;
            }
            if (organization.uuid) {
                whereCondition.organization.uuid = organization.uuid;
            }
        }

        const findOneOptions: FindOneOptions<UserModel> = {
            where: whereCondition,
            relations: {
                organization: true,
                teamMember: {
                    organization: true,
                    team: true,
                },
                permissions: true,
            },
        };

        const userSelected = await this.userRepository.findOne(findOneOptions);

        if (userSelected) {
            return mapSimpleModelToEntity(userSelected, UserEntity);
        }

        return undefined;
    }

    async findUsersWithEmailsInDifferentOrganizations(
        emails: string[],
        organizationId: string,
    ): Promise<UserEntity[]> {
        // Letter case does not make another address: "Bob@x" is the
        // account "bob@x" already has.
        const queryBuilder = this.userRepository.createQueryBuilder('user');
        queryBuilder
            .where('LOWER(user.email) IN (:...emails)', {
                emails: emails.map((email) => email.toLowerCase()),
            })
            .andWhere('user.organization.uuid != :organizationId', {
                organizationId,
            });

        const users = await queryBuilder.getMany();
        return users.map((user) => mapSimpleModelToEntity(user, UserEntity));
    }

    async findFirstOrganizationIdByEmailDomain(
        domain: string,
    ): Promise<string | undefined> {
        const first = await this.userRepository
            .createQueryBuilder('user')
            .innerJoinAndSelect('user.organization', 'organization')
            .where("split_part(LOWER(user.email), '@', 2) = :domain", {
                domain: domain.trim().toLowerCase(),
            })
            .andWhere('user.status != :removed', { removed: STATUS.REMOVED })
            .orderBy('user.createdAt', 'ASC')
            .addOrderBy('user.uuid', 'ASC')
            .limit(1)
            .getOne();
        return first?.organization?.uuid;
    }

    async count(filter: Partial<IUser>): Promise<number> {
        try {
            const { organization, permissions, ...otherFilterAttributes } =
                filter;

            const findOneOptions: FindOneOptions<UserModel> = {
                where: {
                    ...otherFilterAttributes,
                    role: filter.role ? filter.role : undefined,
                    teamMember: filter.teamMember
                        ? (filter.teamMember as any)
                        : undefined,
                },
                relations: {
                    organization: true,
                    profile: true,
                    permissions: true,
                },
            };

            if (organization) {
                // Add organization filter criteria
                findOneOptions.where = {
                    ...findOneOptions.where,
                    organization: {
                        name: organization.name,
                    },
                };
            }

            if (permissions) {
                // Add permissions filter criteria
                findOneOptions.where = {
                    ...findOneOptions.where,
                    permissions: {
                        uuid: permissions.uuid,
                    },
                };
            }

            return this.userRepository.count(findOneOptions);
        } catch (error) {
            failureLogger.error({
                message: 'count failed',
                context: 'UserDatabaseRepository',
                error,
            });
        }
    }

    async getLoginData(email: string): Promise<UserEntity | undefined> {
        try {
            const queryBuilder =
                this.userRepository.createQueryBuilder('users');

            // Exact match first. This is the ONLY lookup on the hot path (the
            // JWT strategy resolves the user by email on every authenticated
            // request, and normal logins pass the stored casing), and it uses
            // the btree index IDX_users_email — `LOWER(email)` would not, so a
            // case-folding predicate here would force a seq scan on every call.
            let userSelected = await queryBuilder
                .leftJoinAndSelect('users.organization', 'organization')
                .where('users.email = :email', { email })
                .getOne();

            // Only when the exact lookup misses, fall back to a case-insensitive
            // match: historical rows were stored with mixed case, so a user
            // typing a different case (or an OAuth provider returning one)
            // would otherwise miss their account — and OAuth would then sign
            // them up a second, empty one. Sign-up runs this for every new
            // address; IDX_users_email_lower serves it. Oldest row wins so the
            // result is deterministic if variants coexist.
            if (!userSelected) {
                userSelected = await this.userRepository
                    .createQueryBuilder('users')
                    .leftJoin('users.organization', 'organization')
                    .addSelect('organization.uuid')
                    .where('LOWER(users.email) = LOWER(:email)', { email })
                    .orderBy('users.createdAt', 'ASC')
                    .getOne();
            }

            if (userSelected) {
                userSelected.organization = {
                    uuid: userSelected.organization.uuid,
                } as any;

                return mapSimpleModelToEntity(userSelected, UserEntity);
            }

            return undefined;
        } catch (error) {
            failureLogger.error({
                message: 'getLoginData failed',
                context: 'UserDatabaseRepository',
                error,
            });
        }
    }

    async existsByEmailIgnoringCase(email: string): Promise<boolean> {
        // No try/catch: a failed lookup must stop sign-up, not let it create
        // a second account. The exact match uses IDX_users_email, the
        // case-folded one IDX_users_email_lower.
        return this.userRepository
            .createQueryBuilder('users')
            .where('users.email = :email', { email })
            .orWhere('LOWER(users.email) = LOWER(:email)', { email })
            .getExists();
    }

    async findInOrganizationByEmailsIgnoringCase(
        emails: string[],
        organizationId: string,
    ): Promise<UserEntity[]> {
        if (emails.length === 0) return [];
        const users = await this.userRepository
            .createQueryBuilder('users')
            .where('users.organization_id = :organizationId', {
                organizationId,
            })
            .andWhere('LOWER(users.email) IN (:...emails)', {
                emails: emails.map((email) => email.toLowerCase()),
            })
            .orderBy('users.createdAt', 'ASC')
            .getMany();
        return users.map((user) => mapSimpleModelToEntity(user, UserEntity));
    }

    async getCryptedPassword(email: string): Promise<string | undefined> {
        const queryBuilder = this.userRepository.createQueryBuilder('user');

        const userSelected = await queryBuilder
            .where('user.email = :email', { email })
            .getOne();

        return userSelected?.password;
    }

    async findById(uuid: string): Promise<UserEntity | undefined> {
        const queryBuilder = this.userRepository.createQueryBuilder('user');

        const userSelected = await queryBuilder
            .where('user.uuid = :uuid', { uuid })
            .getOne();

        if (userSelected) {
            return mapSimpleModelToEntity(userSelected, UserEntity);
        }

        return undefined;
    }

    async create(userEntity: IUser): Promise<UserEntity | undefined> {
        const queryBuilder = this.userRepository.createQueryBuilder('user');

        const userModel = this.userRepository.create(userEntity);
        const user = await queryBuilder.insert().values(userModel).execute();

        if (user?.identifiers[0]?.uuid) {
            const findOneOptions: FindOneOptions<UserModel> = {
                where: {
                    uuid: user.identifiers[0].uuid,
                },
                relations: {
                    organization: true,
                },
            };

            const insertedUser =
                await this.userRepository.findOne(findOneOptions);

            if (insertedUser) {
                return mapSimpleModelToEntity(insertedUser, UserEntity);
            }
        }

        return undefined;
    }
    async update(
        filter: Partial<IUser>,
        data: Partial<IUser>,
    ): Promise<UserEntity | undefined> {
        try {
            const queryBuilder = this.userRepository
                .createQueryBuilder('user')
                .update(UserModel)
                .set(data)
                .where(filter)
                .returning(['uuid']);

            const result = await queryBuilder.execute();

            // Re-read by the key the UPDATE returned, not by `filter`: a
            // filter on a column the update changes (e.g. `status: PENDING`
            // while setting ACTIVE) no longer matches the row it just wrote.
            const updatedUuid: string | undefined = result.raw[0]?.uuid;
            if (!updatedUuid) {
                return undefined;
            }

            const updatedUser = await this.userRepository.findOne({
                where: { uuid: updatedUuid },
            });

            return updatedUser
                ? mapSimpleModelToEntity(updatedUser, UserEntity)
                : undefined;
        } catch (error) {
            // Logging the error and throwing an exception
            console.error('Error updating user:', error);
            throw new Error('Failed to update user', { cause: error });
        }
    }

    async delete(uuid: string): Promise<void> {
        await this.dataSource.transaction(async (manager) => {
            // Delete related records before removing the user
            await manager.query(
                `DELETE FROM profile_configs WHERE profile_id IN (SELECT uuid FROM profiles WHERE user_id = $1)`,
                [uuid],
            );
            await manager.query(`DELETE FROM permissions WHERE user_id = $1`, [
                uuid,
            ]);
            await manager.query(`DELETE FROM profiles WHERE user_id = $1`, [
                uuid,
            ]);
            await manager.query(`DELETE FROM auth WHERE "userUuid" = $1`, [
                uuid,
            ]);
            await manager.query(`DELETE FROM team_member WHERE user_id = $1`, [
                uuid,
            ]);
            await manager.query(`DELETE FROM users WHERE uuid = $1`, [uuid]);
        });
    }

    async findProfileIdsByOrganizationAndRole(
        organizationId: string,
        role: Role,
    ): Promise<string[]> {
        try {
            const queryBuilder =
                this.userRepository.createQueryBuilder('users');

            queryBuilder
                .innerJoinAndSelect('users.profile', 'profile')
                .where('users.organization_id = :organizationId', {
                    organizationId,
                })
                .andWhere('users.role = :role', { role });

            const users = await queryBuilder.getMany();

            return users?.map((user: any) => user.profile.uuid) || [];
        } catch (error) {
            failureLogger.error({
                message: 'findProfileIdsByOrganizationAndRole failed',
                context: 'UserDatabaseRepository',
                error,
            });
        }
    }
}
