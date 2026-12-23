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
import { isSimpleEmailFormat } from '@libs/identity/domain/email-address';
import { isEmailDeliveryConfigured } from '@libs/notifications/infrastructure/adapters/email-providers/email-delivery';

/** Teams whose members an invitation reuses, whatever the user's status. */
const INVITE_REUSABLE_TEAM_STATUSES: readonly STATUS[] = [
    STATUS.ACTIVE,
    STATUS.PENDING,
];

/** Users of the organization an invitation reuses without a team row. */
const INVITE_REUSABLE_USER_STATUSES: readonly STATUS[] = [
    STATUS.ACTIVE,
    STATUS.PENDING,
];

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
            const usersToSendInvite = [];

            // An invited account's address has one reading, as on sign-up:
            // one `@`, no blanks. Anything else is refused before it becomes
            // a user, and surrounding blanks never make a second account.
            const malformed: IInviteResult[] = [];
            members = members
                .map((member) => ({ ...member, email: member.email.trim() }))
                .filter((member) => {
                    if (isSimpleEmailFormat(member.email)) return true;
                    malformed.push({
                        email: member.email,
                        status: 'invalid_email',
                        message: 'This is not a valid email address.',
                    });
                    return false;
                });

            // One decision per address: this organization's own user, a
            // refusal, or a new user (see resolveAddresses).
            const { resolved, refused } = await this.resolveAddresses(
                members,
                organizationAndTeamData,
            );
            const results: IInviteResult[] = [...malformed, ...refused];
            if (resolved.length === 0 && results.length > 0) {
                return { success: false, results };
            }
            members = resolved;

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

    /**
     * Decides, once per address, which user an invitation is for:
     *
     * 1. A user of this organization with the address in any letter case
     *    whom the invitation can reuse: one with a row on an active or
     *    pending team (whatever the user's own status, as the team list
     *    shows them), or one whose status is INVITE_REUSABLE_USER_STATUSES.
     *    The exact spelling wins over a case variant (older versions let
     *    both be created), then the oldest. The team-member row of this
     *    team is taken from that same user only.
     * 2. Otherwise, a user of this organization it cannot reuse (switched
     *    off, or still confirming their email): refused, so the address is
     *    not registered a second time.
     * 3. Otherwise, a user of another organization: refused.
     * 4. Otherwise: a new user (createNewUser).
     *
     * Only step 3 looks outside the organization, and only for addresses
     * steps 1 and 2 left open, so no address is both reused and refused.
     * An address sent more than once (in any case) is decided once.
     *
     * `uuid` (team member) and `userId` arriving in the request body are
     * dropped: a client value would otherwise attach another organization's
     * user or rewrite another organization's team-member row.
     */
    private async resolveAddresses(
        members: IMembers[],
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<{ resolved: IMembers[]; refused: IInviteResult[] }> {
        const { organizationId, teamId } = organizationAndTeamData;
        for (const member of members) {
            delete member.uuid;
            delete member.userId;
        }
        if (members.length === 0) return { resolved: [], refused: [] };

        const [teamRows, organizationUsers] = await Promise.all([
            this.findManyByOrganizationId(organizationId, [
                ...INVITE_REUSABLE_TEAM_STATUSES,
            ]),
            this.usersService.findInOrganizationByEmailsIgnoringCase(
                members.map((member) => member.email),
                organizationId,
            ),
        ]);

        const rowsByUserId = new Map<string, TeamMemberEntity[]>();
        const candidatesByEmail = new Map<string, Map<string, IUser>>();
        const addCandidate = (user?: IUser) => {
            const email = user?.email?.toLowerCase();
            if (!email || !user.uuid) return;
            const sameAddress = candidatesByEmail.get(email) ?? new Map();
            if (!sameAddress.has(user.uuid)) sameAddress.set(user.uuid, user);
            candidatesByEmail.set(email, sameAddress);
        };
        for (const user of organizationUsers ?? []) addCandidate(user);
        for (const row of teamRows ?? []) {
            const userId = row?.user?.uuid;
            if (!userId) continue;
            rowsByUserId.set(userId, [
                ...(rowsByUserId.get(userId) ?? []),
                row,
            ]);
            addCandidate(row.user as IUser);
        }

        // The same address twice in one batch, in any case, is one entry:
        // spelled as a user here already spells it, else as first sent.
        // Every decision below is taken before anything is written, so two
        // copies would otherwise both be registered.
        const spelledAsKnown = (member: IMembers) =>
            [
                ...(candidatesByEmail
                    .get(member.email.toLowerCase())
                    ?.values() ?? []),
            ].some((user) => user.email === member.email);
        const entryByAddress = new Map<string, IMembers>();
        for (const member of members) {
            const address = member.email.toLowerCase();
            const kept = entryByAddress.get(address);
            if (!kept || (!spelledAsKnown(kept) && spelledAsKnown(member))) {
                entryByAddress.set(address, member);
            }
        }
        const unique = members.filter(
            (member) =>
                entryByAddress.get(member.email.toLowerCase()) === member,
        );

        const resolved: IMembers[] = [];
        const refused: IInviteResult[] = [];
        const open: IMembers[] = [];

        for (const member of unique) {
            const sameAddress = [
                ...(candidatesByEmail
                    .get(member.email.toLowerCase())
                    ?.values() ?? []),
            ];
            const reusable = sameAddress.filter(
                (user) =>
                    rowsByUserId.has(user.uuid) ||
                    INVITE_REUSABLE_USER_STATUSES.includes(user.status),
            );
            const chosen =
                reusable.find((user) => user.email === member.email) ??
                reusable[0];

            if (chosen) {
                member.userId = chosen.uuid;
                const rowOnThisTeam = rowsByUserId
                    .get(chosen.uuid)
                    ?.find((row) => row?.team?.uuid === teamId);
                if (rowOnThisTeam) member.uuid = rowOnThisTeam.uuid;
                resolved.push(member);
            } else if (sameAddress.length > 0) {
                refused.push({
                    email: member.email,
                    status: 'user_not_invitable_in_organization',
                    message:
                        'This address already has an account in this organization that is deactivated or not confirmed. An admin can reactivate it.',
                });
            } else {
                open.push(member);
            }
        }

        if (open.length > 0) {
            const elsewhere =
                await this.usersService.findUsersWithEmailsInDifferentOrganizations(
                    open.map((member) => member.email),
                    organizationId,
                );
            const elsewhereByEmail = new Map<string, IUser>(
                elsewhere.map((user) => [user.email.toLowerCase(), user]),
            );
            for (const member of open) {
                const other = elsewhereByEmail.get(member.email.toLowerCase());
                if (other) {
                    refused.push({
                        email: member.email,
                        // No id: it names an account of another organization.
                        status: 'user_already_registered_in_other_organization',
                        message:
                            'User already registered in another organization',
                    });
                } else {
                    resolved.push(member);
                }
            }
        }

        // Keep the order the caller sent.
        const resolvedSet = new Set(resolved);
        return {
            resolved: unique.filter((member) => resolvedSet.has(member)),
            refused,
        };
    }

    /** Registers an address resolveAddresses found no user for. */
    private async createNewUser(
        organizationAndTeamData: OrganizationAndTeamData,
        member: IMembers,
    ): Promise<IUser> {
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
            const inviteLink = `${process.env.API_USER_INVITE_BASE_URL}/invite/${sealInvitation({ userId: user.uuid, email: user.email, mailed: true })}`;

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
