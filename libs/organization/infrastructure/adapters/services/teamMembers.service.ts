import { Inject, Injectable } from '@nestjs/common';
import { sealInvitation } from '@libs/identity/domain/user/invitation-token';
import { randomBytes } from 'crypto';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';

import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';
import {
    ITeamMemberRepository,
    TEAM_MEMBERS_REPOSITORY_TOKEN,
} from '@libs/organization/domain/teamMembers/contracts/teamMembers.repository.contracts';
import { ITeamMemberService } from '@libs/organization/domain/teamMembers/contracts/teamMembers.service.contracts';
import { TeamMemberEntity } from '@libs/organization/domain/teamMembers/entities/teamMember.entity';
import { TeamMemberRole } from '@libs/organization/domain/teamMembers/enums/teamMemberRole.enum';
import {
    IMembers,
    ITeamMember,
    IInviteResult,
    IUpdateOrCreateMembersResponse,
} from '@libs/organization/domain/teamMembers/interfaces/teamMembers.interface';
import {
    IUsersService,
    USER_SERVICE_TOKEN,
} from '@libs/identity/domain/user/contracts/user.service.contract';
import { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import { createLogger } from '@libs/core/log/logger';
import { NotificationService } from '@libs/notifications/application/notification.service';
import { NotificationEvent } from '@libs/notifications/domain/catalog/events';
import { ConnectionAccessService } from '@libs/identity/infrastructure/adapters/services/permissions/connection-access.service';
import { isEmailDeliveryConfigured } from '@libs/notifications/infrastructure/adapters/email-providers/email-delivery';
import {
    INVITE_REUSABLE_TEAM_STATUSES,
    INVITE_REUSABLE_USER_STATUSES,
} from '@libs/identity/domain/user/user-status-access';

@Injectable()
export class TeamMemberService implements ITeamMemberService {
    private readonly logger = createLogger(TeamMemberService.name);

    constructor(
        @Inject(TEAM_MEMBERS_REPOSITORY_TOKEN)
        private readonly teamMembersRepository: ITeamMemberRepository,

        @Inject(USER_SERVICE_TOKEN)
        private readonly usersService: IUsersService,

        private readonly notificationService: NotificationService,

        private readonly connectionAccess: ConnectionAccessService,
    ) {}

    findManyById(ids: string[]): Promise<TeamMemberEntity[]> {
        throw new Error('Method not implemented.');
    }

    findManyByOrganizationId(
        organizationId: string,
        teamStatus: STATUS[],
    ): Promise<TeamMemberEntity[]> {
        return this.teamMembersRepository.findManyByOrganizationId(
            organizationId,
            teamStatus,
        );
    }

    findManyByUser(
        userId: string,
        teamMemberStatus: boolean = true,
    ): Promise<TeamMemberEntity[]> {
        return this.teamMembersRepository.findManyByUser(
            userId,
            teamMemberStatus,
        );
    }

    findManyByRelations(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<TeamMemberEntity[]> {
        return this.teamMembersRepository.findManyByRelations(
            organizationAndTeamData,
        );
    }

    public findOne(filter: Partial<ITeamMember>): Promise<TeamMemberEntity> {
        return this.teamMembersRepository.findOne(filter);
    }

    /**
     * A member joining a workspace reads its Git connections, granted in the
     * same transaction: a member is never created without them. Connections
     * added later start with owners only and are granted one by one.
     */
    async create(teamMember: ITeamMember): Promise<any> {
        const userId = teamMember?.user?.uuid;
        const teamId = teamMember?.team?.uuid;
        if (!userId || !teamId) {
            return this.teamMembersRepository.create(teamMember);
        }
        const created = await this.teamMembersRepository.create(teamMember, {
            alsoWithin: (runner) =>
                this.connectionAccess.grantWorkspaceConnectionsWithin(
                    runner,
                    userId,
                    teamId,
                ),
        });
        this.connectionAccess.forgetUsers([userId]);
        // The repository answers a rolled-back insert with its error: the
        // member does not exist, and the caller must not invite them.
        if (created instanceof Error) throw created;
        return created;
    }

    async update(
        filter: Partial<ITeamMember>,
        teamMember: Partial<ITeamMember>,
    ): Promise<any> {
        return this.teamMembersRepository.update(filter, teamMember);
    }

    updateMembers(
        members: IMembers[],
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<void> {
        return this.teamMembersRepository.updateMembers(
            members,
            organizationAndTeamData,
        );
    }

    deleteMembers(members: TeamMemberEntity[]): Promise<void> {
        return this.teamMembersRepository.deleteMembers(members);
    }

    countTeamMembers(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<number> {
        return this.teamMembersRepository.countTeamMembers(
            organizationAndTeamData,
        );
    }

    async countByUser(
        userId: string,
        teamMemberStatus?: boolean,
    ): Promise<number> {
        return await this.teamMembersRepository.countByUser(
            userId,
            teamMemberStatus,
        );
    }

    getLeaderMembers(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<TeamMemberEntity[]> {
        return this.teamMembersRepository.getLeaderMembers(
            organizationAndTeamData,
        );
    }

    findTeamMembersWithUser(
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<TeamMemberEntity[]> {
        return this.teamMembersRepository.findTeamMembersWithUser(
            organizationAndTeamData,
        );
    }

    async findTeamMembersFormated(
        organizationAndTeamData: OrganizationAndTeamData,
        teamMembersStatus?: boolean,
    ): Promise<{ members: IMembers[] }> {
        try {
            const teamMembers =
                await this.teamMembersRepository.findTeamMembersWithUser(
                    organizationAndTeamData,
                    teamMembersStatus,
                );

            if (!teamMembers || teamMembers.length === 0) {
                return { members: [] };
            }

            const communicationUsersFormatted: IMembers[] = teamMembers.map(
                (member) => ({
                    uuid: member.uuid,
                    active: member.status ?? true,
                    communicationId: member?.communicationId,
                    avatar: member?.avatar,
                    name: member?.name,
                    communication: {
                        name: member?.communication?.name,
                        id: member?.communication?.id,
                    },
                    codeManagement: member?.codeManagement,
                    projectManagement: member?.projectManagement,
                    email: member.user?.email,
                    userId: member.user?.uuid,
                    teamRole: member?.teamRole,
                    userStatus: member?.user?.status,
                    userExists:
                        member.user && member.user.status === STATUS.ACTIVE,
                    role: member?.user?.role || Role.CONTRIBUTOR,
                }),
            );

            return { members: communicationUsersFormatted };
        } catch (error) {
            this.logger.error({
                message: 'Error in findTeamMembersFormated',
                error:
                    error instanceof Error ? error : new Error(String(error)),
                context: 'TeamMemberService.findTeamMembersFormated',
                metadata: {
                    organizationId: organizationAndTeamData.organizationId,
                    teamId: organizationAndTeamData.teamId,
                },
            });
            return { members: [] };
        }
    }

    //#region updateOrCreateMembers
    async updateOrCreateMembers(
        members: IMembers[],
        organizationAndTeamData: OrganizationAndTeamData,
        inviterEmail?: string,
    ): Promise<IUpdateOrCreateMembersResponse> {
        try {
            // Members are identified by email only (client ids are dropped in
            // getUserIdFromMembers); an entry without one cannot be resolved
            // and would reach the create path with an undefined email.
            members = members.filter(
                (member) =>
                    typeof member?.email === 'string' && member.email.trim(),
            );
            const emails = members.map((member) => member.email);
            const usersToSendInvite = [];
            const results: IInviteResult[] = [];

            const { success, problematicUserIds } =
                await this.checkExistingUsersInOtherOrganizations(
                    emails,
                    organizationAndTeamData.organizationId,
                );

            // Process problematic users (users already in other organizations)
            if (problematicUserIds.length > 0) {
                for (const problematicUser of problematicUserIds) {
                    results.push({
                        email: problematicUser.email,
                        status: 'user_already_registered_in_other_organization',
                        uuid: problematicUser.uuid,
                        message:
                            'User already registered in another organization',
                    });
                }
            }

            // If there are problematic users, we still process the valid ones
            if (!success) {
                // Continue processing valid users but return partial success
                const problematicEmails = new Set(
                    problematicUserIds
                        .map((pu) => pu.email?.toLowerCase())
                        .filter(Boolean),
                );
                const validEmails = emails.filter(
                    (email) => !problematicEmails.has(email.toLowerCase()),
                );

                if (validEmails.length === 0) {
                    return {
                        success: false,
                        results,
                    };
                }

                // Filter members to only include valid ones
                members = members.filter(
                    (member) =>
                        !problematicEmails.has(member.email.toLowerCase()),
                );
            }

            members = await this.getUserIdFromMembers(
                members,
                organizationAndTeamData,
            );

            for (const member of members) {
                let user: IUser;

                if (member.userId) {
                    user = await this.usersService.findOne({
                        uuid: member.userId,
                    });

                    if (user && user.status !== STATUS.ACTIVE) {
                        usersToSendInvite.push(user);
                    }
                } else {
                    user = await this.createNewUser(
                        organizationAndTeamData,
                        member,
                    );

                    // An existing user of the organization may come back
                    // here; one who already accepted needs no invitation.
                    if (user?.status !== STATUS.ACTIVE) {
                        usersToSendInvite.push(user);
                    }
                }

                if (!member.uuid) {
                    await this.createTeamMember(
                        organizationAndTeamData,
                        member,
                        user,
                    );
                } else {
                    await this.updateTeamMember(
                        organizationAndTeamData,
                        member,
                    );
                }

                // Add successful result. An install without email sends no
                // invitation: the admin shares the invite link instead.
                const emailDeliveryConfigured = isEmailDeliveryConfigured();
                results.push({
                    email: member.email,
                    status: 'invite_sent',
                    message: emailDeliveryConfigured
                        ? 'Invite sent successfully'
                        : 'Invited. Email is not set up on this install, so share the invite link.',
                    emailDeliveryConfigured,
                });
            }

            if (usersToSendInvite?.length > 0) {
                this.sendInvitations(
                    usersToSendInvite,
                    organizationAndTeamData,
                    inviterEmail,
                ).catch((error) => {
                    this.logger.error({
                        message: 'Error sending invitations',
                        error,
                        context: TeamMemberService.name,
                    });
                });
            }

            return {
                success: true,
                results,
            };
        } catch (error) {
            throw new Error('Error creating or updating team members', {
                cause: error,
            });
        }
    }

    private async checkExistingUsersInOtherOrganizations(
        emails: string[],
        organizationId: string,
    ): Promise<{
        success: boolean;
        problematicUserIds: { email: string; uuid: string }[];
    }> {
        const usersInOtherOrgs =
            await this.usersService.findUsersWithEmailsInDifferentOrganizations(
                emails,
                organizationId,
            );

        const problematicUsers = usersInOtherOrgs.map((user) => ({
            email: user.email,
            uuid: user.uuid,
        }));

        if (problematicUsers.length > 0) {
            return {
                success: false,
                problematicUserIds: problematicUsers,
            };
        }

        return { success: true, problematicUserIds: [] };
    }

    private async getUserIdFromMembers(
        members: IMembers[],
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<IMembers[]> {
        const membersWithUserId: IMembers[] = [];

        // `uuid` (team member) and `userId` arrive in the request body. They
        // are resolved here only from members of the caller's organization,
        // matched by email; a client value would otherwise attach another
        // organization's user (and expose their email) or rewrite another
        // organization's team member row.
        for (const member of members) {
            delete member.uuid;
            delete member.userId;
        }

        // Same teams the other-organization check counts as this
        // organization's (findUsersWithEmailsInDifferentOrganizations).
        const membersOfOrganization = await this.findManyByOrganizationId(
            organizationAndTeamData.organizationId,
            [...INVITE_REUSABLE_TEAM_STATUSES],
        );

        if (!membersOfOrganization) {
            return members;
        }

        const orgMembersByEmail = new Map<
            string,
            typeof membersOfOrganization
        >();
        for (const orgMember of membersOfOrganization) {
            const email = orgMember?.user?.email?.toLowerCase();
            if (!email) continue;
            const sameEmail = orgMembersByEmail.get(email) ?? [];
            sameEmail.push(orgMember);
            orgMembersByEmail.set(email, sameEmail);
        }

        for (const member of members) {
            const sameAddress = member?.email
                ? (orgMembersByEmail.get(member.email.toLowerCase()) ?? [])
                : [];
            // Older versions let case variants of one address become two
            // users here. The exact spelling wins; letter case is only the
            // fallback. Every row used below belongs to that one user.
            const exact = sameAddress.filter(
                (orgMember) => orgMember?.user?.email === member.email,
            );
            const candidates = exact.length > 0 ? exact : sameAddress;
            const chosenUserId = candidates[0]?.user?.uuid;
            const foundMembers = candidates.filter(
                (orgMember) => orgMember?.user?.uuid === chosenUserId,
            );

            if (foundMembers.length > 0) {
                member.userId = chosenUserId;
                foundMembers.forEach((foundMember) => {
                    // If the member is in the same team, we update the uuid.
                    // This is done to prevent the same user from being added more than once to the same team
                    if (
                        foundMember?.team?.uuid ===
                        organizationAndTeamData.teamId
                    ) {
                        member.uuid = foundMember?.uuid;
                        return;
                    }
                });
            }

            membersWithUserId.push(member);
        }

        return membersWithUserId;
    }

    private async createNewUser(
        organizationAndTeamData: OrganizationAndTeamData,
        member: IMembers,
    ): Promise<IUser> {
        // The member lookup only sees users on an active or pending team, so
        // a user of this organization can still exist here, possibly in
        // another letter case; registering the address again would hit the
        // unique constraint or make a case-variant twin. The other-organization
        // check counts the same users as this organization's.
        const existing =
            await this.usersService.findInOrganizationByEmailIgnoringCase(
                member.email,
                organizationAndTeamData.organizationId,
                INVITE_REUSABLE_USER_STATUSES,
            );

        if (existing) {
            return existing;
        }

        return this.usersService.register({
            email: member.email,
            password: this.generateTemporaryPassword(),
            role: Role.CONTRIBUTOR,
            status: STATUS.PENDING,
            organization: {
                uuid: organizationAndTeamData.organizationId,
            },
        });
    }

    private async createTeamMember(
        organizationAndTeamData: OrganizationAndTeamData,
        member: IMembers,
        user: IUser,
    ) {
        const name = member.email.split('@')[0];

        await this.create({
            uuid: member?.uuid,
            name: member?.name ?? name,
            status: member?.active,
            avatar: member?.avatar,
            communicationId: member?.communicationId,
            communication: member?.communication,
            teamRole: member?.teamRole ?? TeamMemberRole.MEMBER,
            user: { uuid: member?.userId || user?.uuid },
            organization: {
                uuid: organizationAndTeamData?.organizationId,
            },
            team: { uuid: organizationAndTeamData?.teamId },
        });
    }

    private async updateTeamMember(
        organizationAndTeamData: OrganizationAndTeamData,
        member: IMembers,
    ) {
        await this.update(
            { uuid: member.uuid },
            {
                uuid: member.uuid,
                name: member.name,
                status: member.active,
                teamRole: member.teamRole ?? TeamMemberRole.MEMBER,
                avatar: member?.avatar,
                communicationId: member?.communicationId,
                communication: member?.communication,
                codeManagement: member?.codeManagement,
                projectManagement: member?.projectManagement,
                organization: {
                    uuid: organizationAndTeamData.organizationId,
                },
                team: { uuid: organizationAndTeamData.teamId },
            },
        );
    }
    //#endregion

    public async sendInvitations(
        usersToSendInvitation: Partial<IUser[]>,
        organizationAndTeamData: OrganizationAndTeamData,
        inviterEmail?: string,
    ) {
        // Use the actual inviter's email if provided, otherwise fall back to the org owner
        let senderEmail = inviterEmail;
        if (!senderEmail) {
            const admin = await this.usersService.findOne({
                organization: {
                    uuid: organizationAndTeamData.organizationId,
                },
                role: Role.OWNER,
            });
            senderEmail = admin?.email;
        }

        for (const userToSendInvitation of usersToSendInvitation) {
            const user = await this.usersService.findOne({
                uuid: userToSendInvitation.uuid,
            });

            const isMemberOfThisOrganization = user?.teamMember?.some(
                (member) =>
                    member.organization?.uuid ===
                    organizationAndTeamData.organizationId,
            );

            if (!isMemberOfThisOrganization) {
                continue;
            }

            // The link carries a sealed invitation, never the user id alone
            // (see invitation-token).
            const inviteLink = `${process.env.API_USER_INVITE_BASE_URL}/invite/${sealInvitation({ userId: user.uuid, email: user.email })}`;

            await this.notificationService.emit({
                event: NotificationEvent.TEAM_MEMBER_INVITED,
                payload: {
                    // Only what the email shows: the payload is stored with
                    // the outbox message and the delivery record, and the
                    // entity carries the password hash.
                    user: {
                        email: user.email,
                        organization: { name: user.organization?.name },
                        // The membership of the team inviting, not another one.
                        teamMember: (user.teamMember ?? [])
                            .filter(
                                (member) =>
                                    member.team?.uuid ===
                                    organizationAndTeamData.teamId,
                            )
                            .map((member) => ({
                                name: member.name,
                                team: { name: member.team?.name },
                            })),
                    },
                    inviterEmail: senderEmail,
                    inviteLink,
                },
                organizationId: organizationAndTeamData.organizationId,
                recipients: { kind: 'user', userId: user.uuid },
            });
        }
    }

    private generateTemporaryPassword(): string {
        // Use cryptographically secure random bytes with rejection sampling
        // to avoid modulo bias when mapping bytes to characters
        const chars =
            'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
        const length = 16;
        // Largest multiple of chars.length that fits in a byte (256)
        // 256 - (256 % 62) = 256 - 8 = 248
        const maxByte = 256 - (256 % chars.length);
        let password = '';

        while (password.length < length) {
            const bytes = randomBytes(length - password.length);
            for (const byte of bytes) {
                if (byte < maxByte) {
                    password += chars[byte % chars.length];
                    if (password.length >= length) break;
                }
            }
        }

        return password;
    }

    async findMembersByCommunicationId(communicationId: string) {
        return await this.teamMembersRepository.findMembersByCommunicationId(
            communicationId,
        );
    }
}
