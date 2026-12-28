import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';
import { TeamMemberRole } from '@libs/organization/domain/teamMembers/enums/teamMemberRole.enum';

import { TeamMemberService } from './teamMembers.service';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({
        log: jest.fn(),
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
        info: jest.fn(),
    }),
}));

describe('TeamMemberService — deterministic logic', () => {
    const makeService = (
        repo: any = {},
        usersService: any = {},
        notificationService: any = {},
    ): TeamMemberService =>
        new TeamMemberService(
            repo as any,
            usersService as any,
            notificationService as any,
            {
                grantWorkspaceConnectionsWithin: jest.fn(),
                forgetUsers: jest.fn(),
            } as any,
        );

    beforeEach(() => {
        jest.clearAllMocks();
    });

    describe('findTeamMembersFormated — member formatting/mapping', () => {
        const orgTeam = { organizationId: 'org-1', teamId: 'team-1' };

        it('returns empty members when repository returns null', async () => {
            const repo = {
                findTeamMembersWithUser: jest.fn().mockResolvedValue(null),
            };
            const service = makeService(repo);

            const result = await service.findTeamMembersFormated(orgTeam);

            expect(result).toEqual({ members: [] });
        });

        it('maps every field exactly for a fully-populated active member', async () => {
            const member = {
                uuid: 'tm-1',
                status: true,
                communicationId: 'comm-1',
                avatar: 'avatar-url',
                name: 'Alice',
                communication: { name: 'Slack', id: 'slack-1' },
                codeManagement: { id: 'gh-1' },
                projectManagement: { id: 'jira-1' },
                teamRole: TeamMemberRole.TEAM_LEADER,
                user: {
                    email: 'alice@example.com',
                    uuid: 'user-1',
                    status: STATUS.ACTIVE,
                    role: Role.OWNER,
                },
            };
            const repo = {
                findTeamMembersWithUser: jest.fn().mockResolvedValue([member]),
            };
            const service = makeService(repo);

            const result = await service.findTeamMembersFormated(orgTeam);

            expect(result).toEqual({
                members: [
                    {
                        uuid: 'tm-1',
                        active: true,
                        communicationId: 'comm-1',
                        avatar: 'avatar-url',
                        name: 'Alice',
                        communication: { name: 'Slack', id: 'slack-1' },
                        codeManagement: { id: 'gh-1' },
                        projectManagement: { id: 'jira-1' },
                        email: 'alice@example.com',
                        userId: 'user-1',
                        teamRole: TeamMemberRole.TEAM_LEADER,
                        userStatus: STATUS.ACTIVE,
                        userExists: true,
                        role: Role.OWNER,
                    },
                ],
            });
        });

        it('defaults active to true when member.status is null/undefined (?? applies)', async () => {
            const repo = {
                findTeamMembersWithUser: jest
                    .fn()
                    .mockResolvedValue([
                        { uuid: 'tm-1', status: undefined, user: undefined },
                    ]),
            };
            const service = makeService(repo);

            const [mapped] = (await service.findTeamMembersFormated(orgTeam))
                .members;

            expect(mapped.active).toBe(true);
        });

        it('keeps active false when member.status is explicitly false (?? does not swallow false)', async () => {
            const repo = {
                findTeamMembersWithUser: jest
                    .fn()
                    .mockResolvedValue([
                        { uuid: 'tm-1', status: false, user: undefined },
                    ]),
            };
            const service = makeService(repo);

            const [mapped] = (await service.findTeamMembersFormated(orgTeam))
                .members;

            expect(mapped.active).toBe(false);
        });

        it('defaults role to CONTRIBUTOR when the user has no role (|| applies)', async () => {
            const repo = {
                findTeamMembersWithUser: jest.fn().mockResolvedValue([
                    {
                        uuid: 'tm-1',
                        status: true,
                        user: { uuid: 'u', status: STATUS.ACTIVE },
                    },
                ]),
            };
            const service = makeService(repo);

            const [mapped] = (await service.findTeamMembersFormated(orgTeam))
                .members;

            expect(mapped.role).toBe(Role.CONTRIBUTOR);
        });

        it('userExists is true only when user exists AND status === ACTIVE', async () => {
            const repo = {
                findTeamMembersWithUser: jest.fn().mockResolvedValue([
                    {
                        uuid: 'active',
                        status: true,
                        user: { uuid: 'u1', status: STATUS.ACTIVE },
                    },
                    {
                        uuid: 'pending',
                        status: true,
                        user: { uuid: 'u2', status: STATUS.PENDING },
                    },
                    { uuid: 'nouser', status: true, user: undefined },
                ]),
            };
            const service = makeService(repo);

            const { members } = await service.findTeamMembersFormated(orgTeam);

            expect(members.map((m: any) => m.userExists)).toEqual([
                true,
                false,
                undefined,
            ]);
        });

        it('resolves email/userId from the nested user and tolerates missing user (undefined, not throw)', async () => {
            const repo = {
                findTeamMembersWithUser: jest
                    .fn()
                    .mockResolvedValue([
                        { uuid: 'tm-1', status: true, user: undefined },
                    ]),
            };
            const service = makeService(repo);

            const [mapped] = (await service.findTeamMembersFormated(orgTeam))
                .members;

            expect(mapped.email).toBeUndefined();
            expect(mapped.userId).toBeUndefined();
            expect((mapped as any).userStatus).toBeUndefined();
        });

        it('falls back to empty members when the repository throws (catch path)', async () => {
            const repo = {
                findTeamMembersWithUser: jest
                    .fn()
                    .mockRejectedValue(new Error('db down')),
            };
            const service = makeService(repo);

            const result = await service.findTeamMembersFormated(orgTeam);

            expect(result).toEqual({ members: [] });
        });
    });

    const makeBaseService = (...args: Parameters<typeof makeService>) =>
        makeService(...args);

    describe("resolveAddresses — matching this organization's members", () => {
        const call = async (
            service: TeamMemberService,
            members: any[],
            orgTeam: any,
        ) =>
            (await (service as any).resolveAddresses(members, orgTeam))
                .resolved;
        // No user of the organization or elsewhere besides the team rows.
        const makeService = (repo: any) =>
            makeBaseService(repo, {
                findInOrganizationByEmailsIgnoringCase: jest
                    .fn()
                    .mockResolvedValue([]),
                findUsersWithEmailsInDifferentOrganizations: jest
                    .fn()
                    .mockResolvedValue([]),
            });

        it('returns the input untouched when the org has no members (null guard)', async () => {
            const repo = {
                findManyByOrganizationId: jest.fn().mockResolvedValue(null),
            };
            const service = makeService(repo);
            const members = [{ email: 'a@x.com' }];

            const result = await call(service, members, {
                organizationId: 'org-1',
                teamId: 'team-1',
            });

            expect(result).toEqual(members);
            expect(repo.findManyByOrganizationId).toHaveBeenCalledWith(
                'org-1',
                [STATUS.ACTIVE, STATUS.PENDING],
            );
        });

        it('assigns userId from the first matching org member (first-wins)', async () => {
            const repo = {
                findManyByOrganizationId: jest.fn().mockResolvedValue([
                    {
                        uuid: 'tm-a',
                        user: { email: 'a@x.com', uuid: 'user-first' },
                        team: { uuid: 'other-team' },
                    },
                    {
                        uuid: 'tm-b',
                        user: { email: 'a@x.com', uuid: 'user-second' },
                        team: { uuid: 'other-team' },
                    },
                ]),
            };
            const service = makeService(repo);
            const members = [{ email: 'a@x.com' }];

            const [result] = await call(service, members, {
                organizationId: 'org-1',
                teamId: 'team-1',
            });

            expect(result.userId).toBe('user-first');
            // No membership on the target team → uuid stays unset
            expect(result.uuid).toBeUndefined();
        });

        it('sets uuid to the membership that belongs to the target team (dedup within same team)', async () => {
            const repo = {
                findManyByOrganizationId: jest.fn().mockResolvedValue([
                    {
                        uuid: 'tm-other',
                        user: { email: 'a@x.com', uuid: 'user-1' },
                        team: { uuid: 'other-team' },
                    },
                    {
                        uuid: 'tm-target',
                        user: { email: 'a@x.com', uuid: 'user-1' },
                        team: { uuid: 'team-1' },
                    },
                ]),
            };
            const service = makeService(repo);
            const members = [{ email: 'a@x.com' }];

            const [result] = await call(service, members, {
                organizationId: 'org-1',
                teamId: 'team-1',
            });

            expect(result.userId).toBe('user-1');
            expect(result.uuid).toBe('tm-target');
        });

        it('leaves userId undefined when no org member email matches', async () => {
            const repo = {
                findManyByOrganizationId: jest.fn().mockResolvedValue([
                    {
                        uuid: 'tm-x',
                        user: { email: 'someone@x.com', uuid: 'user-x' },
                        team: { uuid: 'team-1' },
                    },
                ]),
            };
            const service = makeService(repo);
            const members = [{ email: 'nomatch@x.com' }];

            const [result] = await call(service, members, {
                organizationId: 'org-1',
                teamId: 'team-1',
            });

            expect(result.userId).toBeUndefined();
            expect(result.uuid).toBeUndefined();
        });

        it('preserves order and processes every member', async () => {
            const repo = {
                findManyByOrganizationId: jest.fn().mockResolvedValue([
                    {
                        uuid: 'tm-b',
                        user: { email: 'b@x.com', uuid: 'user-b' },
                        team: { uuid: 'team-1' },
                    },
                ]),
            };
            const service = makeService(repo);
            const members = [{ email: 'a@x.com' }, { email: 'b@x.com' }];

            const result = await call(service, members, {
                organizationId: 'org-1',
                teamId: 'team-1',
            });

            expect(result.map((m: any) => m.email)).toEqual([
                'a@x.com',
                'b@x.com',
            ]);
            expect(result[0].userId).toBeUndefined();
            expect(result[1].userId).toBe('user-b');
            expect(result[1].uuid).toBe('tm-b');
        });
    });

    describe('createTeamMember — email-to-name derivation and defaults', () => {
        const orgTeam = { organizationId: 'org-9', teamId: 'team-9' };
        const call = (service: TeamMemberService, member: any, user: any) =>
            (service as any).createTeamMember(orgTeam, member, user);

        it('derives the name from the local part before @ when no name is given', async () => {
            const create = jest.fn().mockResolvedValue(undefined);
            const service = makeService({ create });

            await call(
                service,
                { email: 'john.doe@example.com' },
                { uuid: 'u' },
            );

            expect(create).toHaveBeenCalledTimes(1);
            expect(create.mock.calls[0][0].name).toBe('john.doe');
        });

        it('prefers the explicit member name over the derived one (?? does not override a provided name)', async () => {
            const create = jest.fn().mockResolvedValue(undefined);
            const service = makeService({ create });

            await call(
                service,
                { email: 'john.doe@example.com', name: 'Johnny' },
                { uuid: 'u' },
            );

            expect(create.mock.calls[0][0].name).toBe('Johnny');
        });

        it('defaults teamRole to MEMBER and user uuid falls back to the created user', async () => {
            const create = jest.fn().mockResolvedValue(undefined);
            const service = makeService({ create });

            await call(
                service,
                { email: 'a@b.com', active: true },
                { uuid: 'created-user' },
            );

            const arg = create.mock.calls[0][0];
            expect(arg.teamRole).toBe(TeamMemberRole.MEMBER);
            expect(arg.user).toEqual({ uuid: 'created-user' });
            expect(arg.organization).toEqual({ uuid: 'org-9' });
            expect(arg.team).toEqual({ uuid: 'team-9' });
            expect(arg.status).toBe(true);
        });

        it('prefers member.userId over the created user uuid (|| picks the truthy left)', async () => {
            const create = jest.fn().mockResolvedValue(undefined);
            const service = makeService({ create });

            await call(
                service,
                { email: 'a@b.com', userId: 'existing-user' },
                { uuid: 'created-user' },
            );

            expect(create.mock.calls[0][0].user).toEqual({
                uuid: 'existing-user',
            });
        });
    });

    describe('generateTemporaryPassword — deterministic shape', () => {
        it('produces a 16-char password from the alphanumeric charset only', () => {
            const service = makeService();

            const password = (service as any).generateTemporaryPassword();

            expect(typeof password).toBe('string');
            expect(password).toHaveLength(16);
            expect(password).toMatch(/^[A-Za-z0-9]{16}$/);
        });

        it('does not repeat the same password across calls (uses randomness)', () => {
            const service = makeService();

            const a = (service as any).generateTemporaryPassword();
            const b = (service as any).generateTemporaryPassword();

            expect(a).not.toBe(b);
        });
    });

    describe('resolveAddresses — ids come from the caller organization only', () => {
        const orgTeam = { organizationId: 'org-1', teamId: 'team-1' };
        const ownMember = {
            uuid: 'tm-own',
            team: { uuid: 'team-1' },
            user: { uuid: 'user-own', email: 'own@acme.dev' },
        };
        const resolve = async (members: any[], orgMembers: any[] | null) => {
            const service = makeService(
                {},
                {
                    findInOrganizationByEmailsIgnoringCase: jest
                        .fn()
                        .mockResolvedValue([]),
                    findUsersWithEmailsInDifferentOrganizations: jest
                        .fn()
                        .mockResolvedValue([]),
                },
            );
            jest.spyOn(service, 'findManyByOrganizationId').mockResolvedValue(
                orgMembers as any,
            );
            return (await (service as any).resolveAddresses(members, orgTeam))
                .resolved;
        };

        it('drops a userId and uuid the client sent for a new email', async () => {
            const [member] = await resolve(
                [
                    {
                        email: 'ghost@acme.dev',
                        userId: 'victim-user',
                        uuid: 'victim-team-member',
                    },
                ],
                [ownMember],
            );
            expect(member.userId).toBeUndefined();
            expect(member.uuid).toBeUndefined();
        });

        it('drops client ids even when the organization has no members yet', async () => {
            const [member] = await resolve(
                [{ email: 'ghost@acme.dev', userId: 'victim-user' }],
                null,
            );
            expect(member.userId).toBeUndefined();
        });

        it('replaces client ids with the matching member of the organization', async () => {
            const [member] = await resolve(
                [
                    {
                        email: 'own@acme.dev',
                        userId: 'victim-user',
                        uuid: 'victim-team-member',
                    },
                ],
                [ownMember],
            );
            expect(member.userId).toBe('user-own');
            expect(member.uuid).toBe('tm-own');
        });
    });

    describe('sendInvitations — only to members of the inviting organization', () => {
        const orgTeam = { organizationId: 'org-1', teamId: 'team-1' };
        const userIn = (uuid: string, organizationId: string) => ({
            uuid,
            email: `${uuid}@acme.dev`,
            teamMember: [{ organization: { uuid: organizationId } }],
        });

        it('skips a user outside the organization and still invites the rest', async () => {
            const users: Record<string, any> = {
                outsider: userIn('outsider', 'org-other'),
                insider: userIn('insider', 'org-1'),
            };
            const usersService = {
                findOne: jest.fn(async ({ uuid }) => users[uuid] ?? null),
            };
            const notificationService = { emit: jest.fn() };
            const service = makeService({}, usersService, notificationService);

            await service.sendInvitations(
                [
                    { uuid: 'outsider' },
                    { uuid: 'missing' },
                    { uuid: 'insider' },
                ] as any,
                orgTeam,
                'admin@acme.dev',
            );

            expect(notificationService.emit).toHaveBeenCalledTimes(1);
            expect(notificationService.emit).toHaveBeenCalledWith(
                expect.objectContaining({
                    recipients: { kind: 'user', userId: 'insider' },
                }),
            );
        });
    });

    describe('sendInvitations — the notification carries only what the email shows', () => {
        it('never puts the user entity (password hash, status, ids) in the payload', async () => {
            const invited = {
                uuid: 'insider',
                email: 'insider@acme.dev',
                password: '$2b$10$hash-of-the-temporary-password',
                status: 'pending',
                role: 'contributor',
                organization: { uuid: 'org-1', name: 'Acme' },
                teamMember: [
                    {
                        name: 'Elsewhere',
                        organization: { uuid: 'org-1' },
                        team: { uuid: 'team-2', name: 'Another team' },
                    },
                    {
                        name: 'Insider',
                        organization: { uuid: 'org-1' },
                        team: { uuid: 'team-1', name: 'Platform' },
                    },
                ],
            };
            const notificationService = { emit: jest.fn() };
            const service = makeService(
                {},
                { findOne: jest.fn(async () => invited) },
                notificationService,
            );

            await service.sendInvitations(
                [{ uuid: 'insider' }] as any,
                { organizationId: 'org-1', teamId: 'team-1' },
                'admin@acme.dev',
            );

            const { payload } = notificationService.emit.mock.calls[0][0];
            expect(payload.user).toEqual({
                email: 'insider@acme.dev',
                organization: { name: 'Acme' },
                teamMember: [{ name: 'Insider', team: { name: 'Platform' } }],
            });
            expect(JSON.stringify(payload)).not.toContain('$2b$10$');
            expect(payload.inviterEmail).toBe('admin@acme.dev');
        });
    });

    describe('sendInvitations — the link carries a sealed invitation', () => {
        it('never puts the bare user id in the invitation link', async () => {
            const cryptoKey = process.env.API_CRYPTO_KEY;
            const baseUrl = process.env.API_USER_INVITE_BASE_URL;
            process.env.API_CRYPTO_KEY = 'cd'.repeat(32);
            process.env.API_USER_INVITE_BASE_URL = 'https://app.example.test';
            try {
                const invited = {
                    uuid: 'insider',
                    email: 'insider@acme.dev',
                    teamMember: [{ organization: { uuid: 'org-1' } }],
                };
                const notificationService = { emit: jest.fn() };
                const service = makeService(
                    {},
                    { findOne: jest.fn(async () => invited) },
                    notificationService,
                );

                await service.sendInvitations(
                    [{ uuid: 'insider' }] as any,
                    { organizationId: 'org-1', teamId: 'team-1' },
                    'admin@acme.dev',
                );

                const link: string =
                    notificationService.emit.mock.calls[0][0].payload
                        .inviteLink;
                const token = link.replace(
                    'https://app.example.test/invite/',
                    '',
                );
                expect(token).not.toBe('insider');
                const { openInvitation } = jest.requireActual(
                    '@libs/identity/domain/user/invitation-token',
                );
                // Mailed: the email's recipient holds it.
                expect(openInvitation(token)).toEqual({
                    userId: 'insider',
                    email: 'insider@acme.dev',
                    mailed: true,
                });
                // Sealed, not encoded: under another key it does not open.
                process.env.API_CRYPTO_KEY = 'ef'.repeat(32);
                expect(openInvitation(token)).toBeNull();
            } finally {
                process.env.API_CRYPTO_KEY = cryptoKey;
                process.env.API_USER_INVITE_BASE_URL = baseUrl;
            }
        });
    });

    describe('updateOrCreateMembers — entries without an email', () => {
        it('ignores them instead of creating a user for an undefined email', async () => {
            const usersService = {
                findOne: jest.fn(),
                findInOrganizationByEmailsIgnoringCase: jest
                    .fn()
                    .mockResolvedValue([]),
                findUsersWithEmailsInDifferentOrganizations: jest
                    .fn()
                    .mockResolvedValue([]),
            };
            const service = makeService({}, usersService, {});
            jest.spyOn(service, 'findManyByOrganizationId').mockResolvedValue(
                [],
            );
            const createNewUser = jest.spyOn(service as any, 'createNewUser');

            const response = await service.updateOrCreateMembers(
                [{ uuid: 'tm-1', name: 'No email' }] as any,
                { organizationId: 'org-1', teamId: 'team-1' },
            );

            expect(createNewUser).not.toHaveBeenCalled();
            expect(response.results).toEqual([]);
        });
    });

    describe('updateOrCreateMembers — the invited address has one reading', () => {
        const build = () => {
            const usersService = {
                findOne: jest.fn(),
                findInOrganizationByEmailsIgnoringCase: jest
                    .fn()
                    .mockResolvedValue([]),
                findUsersWithEmailsInDifferentOrganizations: jest
                    .fn()
                    .mockResolvedValue([]),
            };
            const service = makeService({}, usersService, {});
            jest.spyOn(service, 'findManyByOrganizationId').mockResolvedValue(
                [],
            );
            const createNewUser = jest
                .spyOn(service as any, 'createNewUser')
                .mockResolvedValue({ uuid: 'u-1', email: 'x' });
            return { service, usersService, createNewUser };
        };

        it.each([
            '"a@example.test@"@other.test',
            'a@other.test@example.test',
            'Name <a@example.test>',
            'a b@example.test',
            'example.test',
        ])('refuses %s before it becomes a user', async (email) => {
            const { service, usersService, createNewUser } = build();

            const response = await service.updateOrCreateMembers(
                [{ email }] as any,
                { organizationId: 'org-1', teamId: 'team-1' },
            );

            expect(response.success).toBe(false);
            expect(response.results).toEqual([
                expect.objectContaining({ email, status: 'invalid_email' }),
            ]);
            expect(createNewUser).not.toHaveBeenCalled();
            expect(
                usersService.findInOrganizationByEmailsIgnoringCase,
            ).not.toHaveBeenCalledWith(
                expect.anything(),
                expect.arrayContaining([email]),
            );
        });

        it('reads an address with surrounding blanks as the address itself', async () => {
            const { service, usersService } = build();

            await service
                .updateOrCreateMembers([{ email: '  dev@acme.test ' }] as any, {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                })
                .catch(() => undefined);

            const looked = JSON.stringify(
                usersService.findInOrganizationByEmailsIgnoringCase.mock.calls,
            );
            expect(looked).toContain('"dev@acme.test"');
            expect(looked).not.toContain(' dev@acme.test');
        });
    });

    describe('updateOrCreateMembers — invite, resend and rejection paths', () => {
        const orgTeam = { organizationId: 'org-1', teamId: 'team-1' };
        const invited = {
            email: 'invitee@acme.dev',
            status: 'invite_sent',
            message: 'Invite sent successfully',
            emailDeliveryConfigured: true,
        };
        const EMAIL_ENV_KEYS = [
            'API_NOTIFICATION_EMAIL_PROVIDER',
            'API_SMTP_HOST',
            'RESEND_API_KEY',
        ];
        const savedEnv: Record<string, string | undefined> = {};
        beforeEach(() => {
            for (const key of EMAIL_ENV_KEYS) {
                savedEnv[key] = process.env[key];
                delete process.env[key];
            }
            process.env.RESEND_API_KEY = 'configured';
        });
        afterEach(() => {
            for (const key of EMAIL_ENV_KEYS) {
                if (savedEnv[key] === undefined) delete process.env[key];
                else process.env[key] = savedEnv[key];
            }
        });

        const setup = ({
            orgMembers = [] as any[],
            users = {} as Record<string, any>,
            otherOrg = [] as any[],
            orgUsers = [] as any[],
        } = {}) => {
            const repo = {
                findManyByOrganizationId: jest
                    .fn()
                    .mockResolvedValue(orgMembers),
                create: jest.fn().mockResolvedValue({}),
                update: jest.fn().mockResolvedValue({}),
            };
            const usersService = {
                findUsersWithEmailsInDifferentOrganizations: jest
                    .fn()
                    .mockResolvedValue(otherOrg),
                findOne: jest.fn(async ({ uuid }) => users[uuid] ?? null),
                findInOrganizationByEmailsIgnoringCase: jest
                    .fn()
                    .mockResolvedValue(orgUsers),
                register: jest.fn(async (user) => ({
                    ...user,
                    uuid: 'new-user',
                })),
            };
            const service = makeService(repo, usersService, {});
            const sendInvitations = jest
                .spyOn(service, 'sendInvitations')
                .mockResolvedValue(undefined);
            return { service, repo, usersService, sendInvitations };
        };
        const member = (email: string, extra: any = {}) => ({
            email,
            name: 'Invitee',
            active: true,
            ...extra,
        });
        const orgMember = (team: string) => ({
            uuid: 'tm-1',
            user: { uuid: 'u-1', email: 'invitee@acme.dev' },
            team: { uuid: team },
        });

        it('creates a PENDING contributor for a new email and invites them', async () => {
            const { service, repo, usersService, sendInvitations } = setup();

            const response = await service.updateOrCreateMembers(
                [member('invitee@acme.dev')] as any,
                orgTeam,
                'owner@acme.dev',
            );

            expect(usersService.register).toHaveBeenCalledWith({
                email: 'invitee@acme.dev',
                password: expect.any(String),
                role: Role.CONTRIBUTOR,
                status: STATUS.PENDING,
                organization: { uuid: 'org-1' },
            });
            expect(repo.create).toHaveBeenCalledWith(
                expect.objectContaining({
                    name: 'Invitee',
                    teamRole: TeamMemberRole.MEMBER,
                    user: { uuid: 'new-user' },
                    organization: { uuid: 'org-1' },
                    team: { uuid: 'team-1' },
                }),
                // The member's grants are written in the insert's transaction.
                { alsoWithin: expect.any(Function) },
            );
            expect(repo.update).not.toHaveBeenCalled();
            expect(sendInvitations).toHaveBeenCalledWith(
                [expect.objectContaining({ uuid: 'new-user' })],
                orgTeam,
                'owner@acme.dev',
            );
            expect(response).toEqual({ success: true, results: [invited] });
        });

        it('tells the admin when the install cannot send the invitation email', async () => {
            delete process.env.RESEND_API_KEY;
            const { service } = setup();

            const response = await service.updateOrCreateMembers(
                [member('invitee@acme.dev')] as any,
                orgTeam,
                'owner@acme.dev',
            );

            expect(response.results).toEqual([
                {
                    email: 'invitee@acme.dev',
                    status: 'invite_sent',
                    message:
                        'Invited. Email is not set up on this install, so share the invite link.',
                    emailDeliveryConfigured: false,
                },
            ]);
        });

        it('resends to a member of this team who has not accepted yet, without a new user', async () => {
            const pending = { uuid: 'u-1', status: STATUS.PENDING };
            const { service, repo, usersService, sendInvitations } = setup({
                orgMembers: [orgMember('team-1')],
                users: { 'u-1': pending },
            });

            const response = await service.updateOrCreateMembers(
                [member('invitee@acme.dev')] as any,
                orgTeam,
            );

            expect(usersService.register).not.toHaveBeenCalled();
            expect(repo.create).not.toHaveBeenCalled();
            expect(repo.update).toHaveBeenCalledWith(
                { uuid: 'tm-1' },
                expect.objectContaining({ uuid: 'tm-1', name: 'Invitee' }),
            );
            expect(sendInvitations).toHaveBeenCalledWith(
                [pending],
                orgTeam,
                undefined,
            );
            expect(response).toEqual({ success: true, results: [invited] });
        });

        it('does not invite a member who already accepted', async () => {
            const { service, repo, sendInvitations } = setup({
                orgMembers: [orgMember('team-1')],
                users: { 'u-1': { uuid: 'u-1', status: STATUS.ACTIVE } },
            });

            await service.updateOrCreateMembers(
                [member('invitee@acme.dev')] as any,
                orgTeam,
            );

            expect(repo.update).toHaveBeenCalled();
            expect(sendInvitations).not.toHaveBeenCalled();
        });

        it('adds a member of another team of the organization to this team, reusing the user', async () => {
            const { service, repo, usersService } = setup({
                orgMembers: [orgMember('team-2')],
                users: { 'u-1': { uuid: 'u-1', status: STATUS.ACTIVE } },
            });

            await service.updateOrCreateMembers(
                [member('invitee@acme.dev')] as any,
                orgTeam,
            );

            expect(usersService.register).not.toHaveBeenCalled();
            expect(repo.create).toHaveBeenCalledWith(
                expect.objectContaining({
                    uuid: undefined,
                    user: { uuid: 'u-1' },
                    team: { uuid: 'team-1' },
                }),
                // The member's grants are written in the insert's transaction.
                { alsoWithin: expect.any(Function) },
            );
        });

        it('rejects an email registered in another organization and still invites the rest', async () => {
            const { service, usersService } = setup({
                otherOrg: [
                    { email: 'taken@other.dev', uuid: 'u-x', extra: 'x' },
                ],
            });

            const response = await service.updateOrCreateMembers(
                [member('taken@other.dev'), member('invitee@acme.dev')] as any,
                orgTeam,
            );

            expect(usersService.register).toHaveBeenCalledTimes(1);
            expect(usersService.register).toHaveBeenCalledWith(
                expect.objectContaining({ email: 'invitee@acme.dev' }),
            );
            expect(response).toEqual({
                success: true,
                results: [
                    {
                        email: 'taken@other.dev',
                        status: 'user_already_registered_in_other_organization',
                        message:
                            'User already registered in another organization',
                    },
                    invited,
                ],
            });
        });

        it('rejects an email registered in another organization in another letter case', async () => {
            const { service, usersService } = setup({
                otherOrg: [{ email: 'taken@other.dev', uuid: 'u-x' }],
            });

            await service.updateOrCreateMembers(
                [member('Taken@Other.dev'), member('invitee@acme.dev')] as any,
                orgTeam,
            );

            expect(usersService.register).toHaveBeenCalledTimes(1);
            expect(usersService.register).toHaveBeenCalledWith(
                expect.objectContaining({ email: 'invitee@acme.dev' }),
            );
        });

        it('reuses the member of this organization whose email differs only in letter case', async () => {
            const pending = { uuid: 'u-1', status: STATUS.PENDING };
            const { service, usersService } = setup({
                orgMembers: [orgMember('team-1')],
                users: { 'u-1': pending },
            });

            await service.updateOrCreateMembers(
                [member('Invitee@Acme.dev')] as any,
                orgTeam,
            );

            expect(usersService.register).not.toHaveBeenCalled();
        });

        it('invites the exact-case user when two users of this organization differ only in case', async () => {
            const userA = { uuid: 'u-A', status: STATUS.PENDING };
            const userB = { uuid: 'u-B', status: STATUS.PENDING };
            const { service, repo, usersService, sendInvitations } = setup({
                orgMembers: [
                    {
                        uuid: 'tm-A',
                        user: { uuid: 'u-A', email: 'Bob@acme.dev' },
                        team: { uuid: 'team-1' },
                    },
                    {
                        uuid: 'tm-B',
                        user: { uuid: 'u-B', email: 'bob@acme.dev' },
                        team: { uuid: 'team-1' },
                    },
                ],
                users: { 'u-A': userA, 'u-B': userB },
            });

            await service.updateOrCreateMembers(
                [member('bob@acme.dev')] as any,
                orgTeam,
            );

            expect(usersService.register).not.toHaveBeenCalled();
            expect(repo.update).toHaveBeenCalledTimes(1);
            expect(repo.update).toHaveBeenCalledWith(
                { uuid: 'tm-B' },
                expect.objectContaining({ uuid: 'tm-B' }),
            );
            expect(sendInvitations).toHaveBeenCalledWith(
                [userB],
                orgTeam,
                undefined,
            );
        });

        it('rejects each of several emails registered in other organizations', async () => {
            const { service, usersService } = setup({
                otherOrg: [
                    { email: 'a@other.dev', uuid: 'u-a' },
                    { email: 'b@other.dev', uuid: 'u-b' },
                ],
            });

            await service.updateOrCreateMembers(
                [
                    member('a@other.dev'),
                    member('b@other.dev'),
                    member('invitee@acme.dev'),
                ] as any,
                orgTeam,
            );

            expect(usersService.register).toHaveBeenCalledTimes(1);
            expect(usersService.register).toHaveBeenCalledWith(
                expect.objectContaining({ email: 'invitee@acme.dev' }),
            );
        });

        it('skips an empty entry in the list', async () => {
            const { service, usersService } = setup();

            const response = await service.updateOrCreateMembers(
                [null, member('invitee@acme.dev')] as any,
                orgTeam,
            );

            expect(usersService.register).toHaveBeenCalledTimes(1);
            expect(response.results).toEqual([invited]);
        });

        it('stops when every email is registered in another organization', async () => {
            const { service, repo, usersService, sendInvitations } = setup({
                otherOrg: [{ email: 'taken@other.dev', uuid: 'u-x' }],
            });

            const response = await service.updateOrCreateMembers(
                [member('taken@other.dev')] as any,
                orgTeam,
            );

            expect(response.success).toBe(false);
            expect(response.results).toHaveLength(1);
            expect(repo.create).not.toHaveBeenCalled();
            expect(repo.update).not.toHaveBeenCalled();
            expect(usersService.register).not.toHaveBeenCalled();
            expect(sendInvitations).not.toHaveBeenCalled();
        });

        it('reuses a user of the organization that has no team membership instead of registering it again', async () => {
            // e.g. their only team was deactivated: the member lookup (by
            // active/pending teams) misses them, but the user row exists.
            const existing = {
                uuid: 'u-1',
                email: 'invitee@acme.dev',
                status: STATUS.PENDING,
            };
            const { service, repo, usersService, sendInvitations } = setup({
                orgUsers: [existing],
                users: { 'u-1': existing },
            });

            await service.updateOrCreateMembers(
                [member('invitee@acme.dev')] as any,
                orgTeam,
            );

            expect(
                usersService.findInOrganizationByEmailsIgnoringCase,
            ).toHaveBeenCalledWith(['invitee@acme.dev'], 'org-1');
            expect(usersService.register).not.toHaveBeenCalled();
            expect(repo.create).toHaveBeenCalledWith(
                expect.objectContaining({ user: { uuid: 'u-1' } }),
                { alsoWithin: expect.any(Function) },
            );
            expect(sendInvitations).toHaveBeenCalledWith(
                [existing],
                orgTeam,
                undefined,
            );
        });

        it('adds an existing active user of the organization without inviting them', async () => {
            const active = {
                uuid: 'u-1',
                email: 'invitee@acme.dev',
                status: STATUS.ACTIVE,
            };
            const { service, usersService, sendInvitations } = setup({
                orgUsers: [active],
                users: { 'u-1': active },
            });

            await service.updateOrCreateMembers(
                [member('invitee@acme.dev')] as any,
                orgTeam,
            );

            expect(usersService.register).not.toHaveBeenCalled();
            expect(sendInvitations).not.toHaveBeenCalled();
        });

        // One decision per address: this organization's user first, then a
        // refusal, then another organization, then a new user. Each case
        // below also has a case variant in another organization, which must
        // never decide the outcome when this organization has the address.
        describe('one decision per address', () => {
            const twinElsewhere = [{ email: 'Bob@acme.dev', uuid: 'u-other' }];
            const bob = (status: STATUS, email = 'bob@acme.dev') => ({
                uuid: 'u-bob',
                email,
                status,
            });
            const teamRow = (user: any, team: string) => ({
                uuid: 'tm-bob',
                user,
                team: { uuid: team },
            });

            it.each([STATUS.PENDING_EMAIL, STATUS.INACTIVE])(
                'reuses a %s user who is on an active team (reached by team)',
                async (status) => {
                    const user = bob(status);
                    const { service, repo, usersService } = setup({
                        orgMembers: [teamRow(user, 'team-2')],
                        orgUsers: [user],
                        users: { 'u-bob': user },
                        otherOrg: twinElsewhere,
                    });

                    const response = await service.updateOrCreateMembers(
                        [member('bob@acme.dev')] as any,
                        orgTeam,
                    );

                    expect(response.results.map((r) => r.status)).toEqual([
                        'invite_sent',
                    ]);
                    expect(usersService.register).not.toHaveBeenCalled();
                    expect(repo.create).toHaveBeenCalledWith(
                        expect.objectContaining({ user: { uuid: 'u-bob' } }),
                        { alsoWithin: expect.any(Function) },
                    );
                    expect(
                        usersService.findUsersWithEmailsInDifferentOrganizations,
                    ).not.toHaveBeenCalled();
                },
            );

            it.each([
                ['bob@acme.dev', STATUS.ACTIVE],
                ['Bob@acme.dev', STATUS.ACTIVE],
                ['bob@acme.dev', STATUS.PENDING],
                ['BOB@ACME.DEV', STATUS.PENDING],
            ])(
                'reuses a user with no team row when invited as %s (%s)',
                async (invited, status) => {
                    const user = bob(status, 'BOB@acme.dev');
                    const { service, usersService } = setup({
                        orgUsers: [user],
                        users: { 'u-bob': user },
                        otherOrg: twinElsewhere,
                    });

                    const response = await service.updateOrCreateMembers(
                        [member(invited)] as any,
                        orgTeam,
                    );

                    expect(response.results.map((r) => r.status)).toEqual([
                        'invite_sent',
                    ]);
                    expect(usersService.register).not.toHaveBeenCalled();
                },
            );

            it.each([
                STATUS.INACTIVE,
                STATUS.REMOVED,
                STATUS.PENDING_EMAIL,
                STATUS.AWAITING_APPROVAL,
            ])(
                'refuses, without registering, an address this organization has on a %s user with no team row',
                async (status) => {
                    const user = bob(status, 'BOB@acme.dev');
                    const { service, repo, usersService } = setup({
                        orgUsers: [user],
                        otherOrg: twinElsewhere,
                    });

                    const response = await service.updateOrCreateMembers(
                        [member('bob@acme.dev')] as any,
                        orgTeam,
                    );

                    expect(response).toEqual({
                        success: false,
                        results: [
                            expect.objectContaining({
                                email: 'bob@acme.dev',
                                status: 'user_not_invitable_in_organization',
                            }),
                        ],
                    });
                    expect(usersService.register).not.toHaveBeenCalled();
                    expect(repo.create).not.toHaveBeenCalled();
                },
            );

            it('refuses an address only another organization has, in any case', async () => {
                const { service, usersService } = setup({
                    otherOrg: twinElsewhere,
                });

                const response = await service.updateOrCreateMembers(
                    [member('bob@acme.dev')] as any,
                    orgTeam,
                );

                expect(response).toEqual({
                    success: false,
                    results: [
                        {
                            email: 'bob@acme.dev',
                            status: 'user_already_registered_in_other_organization',
                            message:
                                'User already registered in another organization',
                        },
                    ],
                });
                expect(
                    usersService.findUsersWithEmailsInDifferentOrganizations,
                ).toHaveBeenCalledWith(['bob@acme.dev'], 'org-1');
                expect(usersService.register).not.toHaveBeenCalled();
            });

            it("prefers the exact spelling between two reusable users, and takes this team's row only from that user", async () => {
                const upper = {
                    uuid: 'u-A',
                    email: 'Bob@acme.dev',
                    status: STATUS.PENDING,
                };
                const lower = {
                    uuid: 'u-B',
                    email: 'bob@acme.dev',
                    status: STATUS.PENDING,
                };
                const { service, repo, sendInvitations } = setup({
                    orgMembers: [
                        { uuid: 'tm-A', user: upper, team: { uuid: 'team-1' } },
                    ],
                    orgUsers: [upper, lower],
                    users: { 'u-A': upper, 'u-B': lower },
                });

                await service.updateOrCreateMembers(
                    [member('bob@acme.dev')] as any,
                    orgTeam,
                );

                // u-B has no row on team-1: a new row for u-B, tm-A untouched.
                expect(repo.update).not.toHaveBeenCalled();
                expect(repo.create).toHaveBeenCalledWith(
                    expect.objectContaining({ user: { uuid: 'u-B' } }),
                    { alsoWithin: expect.any(Function) },
                );
                expect(sendInvitations).toHaveBeenCalledWith(
                    [lower],
                    orgTeam,
                    undefined,
                );
            });

            it.each([
                [['bob@acme.dev', 'Bob@acme.dev']],
                [['bob@acme.dev', 'bob@acme.dev']],
            ])(
                'registers a new address sent twice in one batch only once (%j)',
                async (emails) => {
                    const { service, repo, usersService, sendInvitations } =
                        setup();

                    const response = await service.updateOrCreateMembers(
                        emails.map((email) => member(email)) as any,
                        orgTeam,
                    );

                    expect(usersService.register).toHaveBeenCalledTimes(1);
                    expect(usersService.register).toHaveBeenCalledWith(
                        expect.objectContaining({ email: 'bob@acme.dev' }),
                    );
                    expect(repo.create).toHaveBeenCalledTimes(1);
                    expect(sendInvitations).toHaveBeenCalledWith(
                        [expect.objectContaining({ uuid: 'new-user' })],
                        orgTeam,
                        undefined,
                    );
                    expect(response.results).toEqual([
                        expect.objectContaining({
                            email: 'bob@acme.dev',
                            status: 'invite_sent',
                        }),
                    ]);
                },
            );

            it("keeps the existing user's spelling when an address comes twice", async () => {
                const upper = {
                    uuid: 'u-A',
                    email: 'Bob@acme.dev',
                    status: STATUS.PENDING,
                };
                const lower = {
                    uuid: 'u-B',
                    email: 'bob@acme.dev',
                    status: STATUS.PENDING,
                };
                const { service, repo, usersService } = setup({
                    orgUsers: [upper, lower],
                    users: { 'u-A': upper, 'u-B': lower },
                });

                await service.updateOrCreateMembers(
                    [member('BOB@ACME.DEV'), member('Bob@acme.dev')] as any,
                    orgTeam,
                );

                expect(usersService.register).not.toHaveBeenCalled();
                expect(repo.create).toHaveBeenCalledTimes(1);
                expect(repo.create).toHaveBeenCalledWith(
                    expect.objectContaining({ user: { uuid: 'u-A' } }),
                    { alsoWithin: expect.any(Function) },
                );
            });

            it('refuses a repeated address once when this organization cannot reuse it', async () => {
                const { service, usersService } = setup({
                    orgUsers: [bob(STATUS.INACTIVE)],
                });

                const response = await service.updateOrCreateMembers(
                    [member('bob@acme.dev'), member('BOB@acme.dev')] as any,
                    orgTeam,
                );

                expect(response.results).toEqual([
                    expect.objectContaining({
                        email: 'bob@acme.dev',
                        status: 'user_not_invitable_in_organization',
                    }),
                ]);
                expect(usersService.register).not.toHaveBeenCalled();
            });

            it('handles a mixed batch address by address', async () => {
                const reusable = bob(STATUS.ACTIVE);
                const switchedOff = {
                    uuid: 'u-carol',
                    email: 'carol@acme.dev',
                    status: STATUS.INACTIVE,
                };
                const { service, usersService } = setup({
                    orgUsers: [reusable, switchedOff],
                    users: { 'u-bob': reusable },
                    otherOrg: [{ email: 'dave@other.dev', uuid: 'u-dave' }],
                });

                const response = await service.updateOrCreateMembers(
                    [
                        member('bob@acme.dev'),
                        member('carol@acme.dev'),
                        member('dave@other.dev'),
                        member('erin@acme.dev'),
                    ] as any,
                    orgTeam,
                );

                expect(
                    Object.fromEntries(
                        response.results.map((r) => [r.email, r.status]),
                    ),
                ).toEqual({
                    'bob@acme.dev': 'invite_sent',
                    'carol@acme.dev': 'user_not_invitable_in_organization',
                    'dave@other.dev':
                        'user_already_registered_in_other_organization',
                    'erin@acme.dev': 'invite_sent',
                });
                // Only addresses this organization has no user for are
                // looked up elsewhere; only erin is registered.
                expect(
                    usersService.findUsersWithEmailsInDifferentOrganizations,
                ).toHaveBeenCalledWith(
                    ['dave@other.dev', 'erin@acme.dev'],
                    'org-1',
                );
                expect(usersService.register).toHaveBeenCalledTimes(1);
                expect(usersService.register).toHaveBeenCalledWith(
                    expect.objectContaining({ email: 'erin@acme.dev' }),
                );
            });
        });

        it('updates the membership without inviting when its user is gone', async () => {
            // The member was listed, but the user row was deleted before
            // the loop reached it.
            const { service, repo, sendInvitations } = setup({
                orgMembers: [orgMember('team-1')],
            });

            const response = await service.updateOrCreateMembers(
                [member('invitee@acme.dev')] as any,
                orgTeam,
            );

            expect(repo.update).toHaveBeenCalled();
            expect(sendInvitations).not.toHaveBeenCalled();
            expect(response.results).toEqual([invited]);
        });

        it('ignores a blank email', async () => {
            const { service, usersService } = setup();

            const response = await service.updateOrCreateMembers(
                [member('   ')] as any,
                orgTeam,
            );

            expect(
                usersService.findInOrganizationByEmailsIgnoringCase,
            ).not.toHaveBeenCalled();
            expect(
                usersService.findUsersWithEmailsInDifferentOrganizations,
            ).not.toHaveBeenCalled();
            expect(usersService.register).not.toHaveBeenCalled();
            expect(response).toEqual({ success: true, results: [] });
        });

        it('answers before the invitation emails go out and survives their failure', async () => {
            const { service, sendInvitations } = setup();
            sendInvitations.mockRejectedValueOnce(new Error('smtp down'));

            const response = await service.updateOrCreateMembers(
                [member('invitee@acme.dev')] as any,
                orgTeam,
            );

            expect(response).toEqual({ success: true, results: [invited] });
        });

        it('wraps a persistence failure and keeps it as the cause', async () => {
            const { service, repo } = setup();
            const cause = new Error('db down');
            repo.create.mockRejectedValueOnce(cause);

            const failure = await service
                .updateOrCreateMembers(
                    [member('invitee@acme.dev')] as any,
                    orgTeam,
                )
                .catch((error: Error) => error);

            expect((failure as Error).message).toBe(
                'Error creating or updating team members',
            );
            expect((failure as Error).cause).toBe(cause);
        });
    });
});
