import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { REQUEST } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';

import { EraseUserUseCase } from '@libs/data-deletion/application/use-cases/erase-user.use-case';
import { deletionConflict } from '@libs/data-deletion/domain/deletion-conflict';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';
import { NotificationService } from '@libs/notifications/application/notification.service';
import { NotificationEvent } from '@libs/notifications/domain/catalog/events';
import { NotificationChannel } from '@libs/notifications/domain/enums/channel.enum';
import { TEAM_MEMBERS_SERVICE_TOKEN } from '@libs/organization/domain/teamMembers/contracts/teamMembers.service.contracts';

import { DeleteTeamMembersUseCase } from './delete.use-case';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
        debug: jest.fn(),
    }),
}));

describe('DeleteTeamMembersUseCase — org.member_removed emit', () => {
    let useCase: DeleteTeamMembersUseCase;
    let teamMembers: {
        findOne: jest.Mock;
        findManyByUser: jest.Mock;
        countByUser: jest.Mock;
        deleteMembers: jest.Mock;
    };
    let deleteUser: { execute: jest.Mock };
    let notify: { emit: jest.Mock };

    const REMOVED_USER = {
        uuid: 'user-1',
        name: 'Alex Rivera',
        email: 'alex@acme.com',
    };
    const MEMBER = {
        uuid: 'tm-1',
        user: REMOVED_USER,
        team: { uuid: 'team-1', name: 'Engineering' },
        organization: { uuid: 'org-1', name: 'Acme Inc' },
    };

    beforeEach(async () => {
        teamMembers = {
            findOne: jest.fn().mockResolvedValue(MEMBER),
            findManyByUser: jest.fn().mockResolvedValue([MEMBER]),
            countByUser: jest.fn().mockResolvedValue(1),
            deleteMembers: jest.fn().mockResolvedValue(undefined),
        };
        deleteUser = { execute: jest.fn().mockResolvedValue(undefined) };
        notify = { emit: jest.fn().mockResolvedValue(undefined) };

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                DeleteTeamMembersUseCase,
                { provide: TEAM_MEMBERS_SERVICE_TOKEN, useValue: teamMembers },
                { provide: EraseUserUseCase, useValue: deleteUser },
                { provide: NotificationService, useValue: notify },
                {
                    provide: REQUEST,
                    useValue: {
                        user: {
                            uuid: 'admin-1',
                            email: 'admin@acme.com',
                            organization: { uuid: 'org-1', name: 'Acme Inc' },
                        },
                    },
                },
            ],
        }).compile();

        useCase = module.get(DeleteTeamMembersUseCase);
    });

    it('emits with the per-recipient channel split (email to removed user, in-app to owners)', async () => {
        await useCase.execute('tm-1');

        expect(notify.emit).toHaveBeenCalledWith(
            expect.objectContaining({
                event: NotificationEvent.ORG_MEMBER_REMOVED,
                organizationId: 'org-1',
                recipients: [
                    {
                        kind: 'email',
                        email: 'alex@acme.com',
                        channels: [NotificationChannel.EMAIL],
                    },
                    {
                        kind: 'role',
                        role: Role.OWNER,
                        channels: [NotificationChannel.IN_APP],
                    },
                ],
                payload: expect.objectContaining({
                    removedUser: {
                        name: 'Alex Rivera',
                        email: 'alex@acme.com',
                    },
                    removedBy: 'admin@acme.com',
                    organizationName: 'Acme Inc',
                    removedAt: expect.any(String),
                }),
            }),
        );
    });

    it('skips the emit when the removed member has no email', async () => {
        teamMembers.findOne.mockResolvedValueOnce({
            ...MEMBER,
            user: { uuid: 'user-1' }, // no email
        });

        await useCase.execute('tm-1');

        expect(notify.emit).not.toHaveBeenCalled();
    });

    it('falls back to admin uuid for removedBy when admin email is missing', async () => {
        const module: TestingModule = await Test.createTestingModule({
            providers: [
                DeleteTeamMembersUseCase,
                { provide: TEAM_MEMBERS_SERVICE_TOKEN, useValue: teamMembers },
                { provide: EraseUserUseCase, useValue: deleteUser },
                { provide: NotificationService, useValue: notify },
                {
                    provide: REQUEST,
                    useValue: {
                        user: {
                            uuid: 'admin-1',
                            organization: { uuid: 'org-1', name: 'Acme Inc' },
                        },
                    },
                },
            ],
        }).compile();
        const sansEmail = module.get(DeleteTeamMembersUseCase);

        await sansEmail.execute('tm-1');

        expect(notify.emit).toHaveBeenCalledWith(
            expect.objectContaining({
                payload: expect.objectContaining({ removedBy: 'admin-1' }),
            }),
        );
    });

    it('does not block the delete flow if notify.emit fails', async () => {
        notify.emit.mockRejectedValueOnce(new Error('outbox down'));

        await expect(useCase.execute('tm-1')).resolves.not.toThrow();
        // Single-team removal erases the user, team membership included.
        expect(deleteUser.execute).toHaveBeenCalledWith({
            userId: 'user-1',
            organizationId: 'org-1',
            reason: 'member_removal',
        });
        expect(teamMembers.deleteMembers).not.toHaveBeenCalled();
    });

    it('removes nothing and notifies no one when the erasure is refused', async () => {
        deleteUser.execute.mockRejectedValueOnce(
            deletionConflict('SOLE_OWNER'),
        );

        await expect(useCase.execute('tm-1')).rejects.toMatchObject({
            response: { code: 'SOLE_OWNER' },
        });
        expect(teamMembers.deleteMembers).not.toHaveBeenCalled();
        expect(notify.emit).not.toHaveBeenCalled();
    });
});

describe('DeleteTeamMembersUseCase — self-deletion guard', () => {
    const buildMember = (memberUuid: string, userUuid: string) => ({
        uuid: memberUuid,
        user: {
            uuid: userUuid,
            name: 'Member',
            email: `${userUuid}@acme.com`,
        },
        team: { uuid: 'team-1', name: 'Engineering' },
        organization: { uuid: 'org-1', name: 'Acme Inc' },
    });

    const build = async (requestUserUuid: string) => {
        const teamMembers = {
            findOne: jest.fn(),
            findManyByUser: jest.fn().mockResolvedValue([]),
            countByUser: jest.fn().mockResolvedValue(1),
            deleteMembers: jest.fn().mockResolvedValue(undefined),
        };
        const deleteUser = { execute: jest.fn().mockResolvedValue(undefined) };
        const notify = { emit: jest.fn().mockResolvedValue(undefined) };

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                DeleteTeamMembersUseCase,
                { provide: TEAM_MEMBERS_SERVICE_TOKEN, useValue: teamMembers },
                { provide: EraseUserUseCase, useValue: deleteUser },
                { provide: NotificationService, useValue: notify },
                {
                    provide: REQUEST,
                    useValue: {
                        user: {
                            uuid: requestUserUuid,
                            email: `${requestUserUuid}@acme.com`,
                            organization: { uuid: 'org-1', name: 'Acme Inc' },
                        },
                    },
                },
            ],
        }).compile();

        return {
            useCase: module.get(DeleteTeamMembersUseCase),
            teamMembers,
            deleteUser,
        };
    };

    it('throws and deletes nothing when a user removes their own account', async () => {
        const { useCase, teamMembers, deleteUser } = await build('user-self');
        teamMembers.findOne.mockResolvedValue(
            buildMember('member-self', 'user-self'),
        );

        await expect(useCase.execute('member-self')).rejects.toBeInstanceOf(
            ForbiddenException,
        );

        expect(teamMembers.deleteMembers).not.toHaveBeenCalled();
        expect(deleteUser.execute).not.toHaveBeenCalled();
    });

    it('still removes a different member', async () => {
        const { useCase, teamMembers, deleteUser } = await build('user-self');
        const target = buildMember('member-2', 'user-2');
        teamMembers.findOne.mockResolvedValue(target);

        await useCase.execute('member-2');

        expect(deleteUser.execute).toHaveBeenCalledWith({
            userId: 'user-2',
            organizationId: 'org-1',
            reason: 'member_removal',
        });
    });
});

describe('DeleteTeamMembersUseCase — organization isolation', () => {
    const OWN_MEMBER = {
        uuid: 'member-own',
        user: { uuid: 'user-own', name: 'Own', email: 'own@acme.com' },
        team: { uuid: 'team-acme', name: 'Engineering' },
        organization: { uuid: 'org-acme', name: 'Acme Inc' },
    };
    const FOREIGN_MEMBER = {
        uuid: 'member-foreign',
        user: { uuid: 'user-foreign', name: 'Foreign', email: 'f@globex.com' },
        team: { uuid: 'team-globex', name: 'Platform' },
        organization: { uuid: 'org-globex', name: 'Globex' },
    };

    // Behaves like the repository: `uuid` always narrows, and an
    // `organization` filter narrows further. A lookup without the
    // organization filter finds members of any organization.
    const lookup = (filter: {
        uuid?: string;
        organization?: { uuid?: string };
    }) =>
        Promise.resolve(
            [OWN_MEMBER, FOREIGN_MEMBER].find(
                (m) =>
                    m.uuid === filter.uuid &&
                    (!filter.organization?.uuid ||
                        m.organization.uuid === filter.organization.uuid),
            ),
        );

    const build = async () => {
        const teamMembers = {
            findOne: jest.fn(lookup),
            findManyByUser: jest.fn().mockResolvedValue([]),
            countByUser: jest.fn().mockResolvedValue(1),
            deleteMembers: jest.fn().mockResolvedValue(undefined),
        };
        const deleteUser = { execute: jest.fn().mockResolvedValue(undefined) };
        const notify = { emit: jest.fn().mockResolvedValue(undefined) };

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                DeleteTeamMembersUseCase,
                { provide: TEAM_MEMBERS_SERVICE_TOKEN, useValue: teamMembers },
                { provide: EraseUserUseCase, useValue: deleteUser },
                { provide: NotificationService, useValue: notify },
                {
                    provide: REQUEST,
                    useValue: {
                        user: {
                            uuid: 'owner-acme',
                            email: 'owner@acme.com',
                            organization: {
                                uuid: 'org-acme',
                                name: 'Acme Inc',
                            },
                        },
                    },
                },
            ],
        }).compile();

        return {
            useCase: module.get(DeleteTeamMembersUseCase),
            teamMembers,
            deleteUser,
            notify,
        };
    };

    it('does not remove a member of another organization, nor delete their user', async () => {
        const { useCase, teamMembers, deleteUser, notify } = await build();

        await expect(useCase.execute('member-foreign')).rejects.toBeInstanceOf(
            NotFoundException,
        );

        expect(teamMembers.deleteMembers).not.toHaveBeenCalled();
        expect(deleteUser.execute).not.toHaveBeenCalled();
        expect(notify.emit).not.toHaveBeenCalled();
    });

    it('answers 404, not 500, for a member that does not exist', async () => {
        const { useCase, teamMembers } = await build();

        await expect(useCase.execute('member-missing')).rejects.toBeInstanceOf(
            NotFoundException,
        );
        expect(teamMembers.deleteMembers).not.toHaveBeenCalled();
    });

    it('still removes a member of the caller organization', async () => {
        const { useCase, deleteUser } = await build();

        await useCase.execute('member-own');

        expect(deleteUser.execute).toHaveBeenCalledWith(
            expect.objectContaining({
                userId: 'user-own',
                reason: 'member_removal',
            }),
        );
    });
});
