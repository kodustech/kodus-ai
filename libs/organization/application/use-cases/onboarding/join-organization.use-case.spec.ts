import { ForbiddenException } from '@nestjs/common';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { JoinOrganizationUseCase } from './join-organization.use-case';


const joinableOrganizations = (orgs: { uuid: string }[]) => ({
    execute: jest.fn().mockResolvedValue(orgs),
});

describe('JoinOrganizationUseCase', () => {
    const createDeps = () => {
        const userService = {
            findOne: jest.fn(),
            update: jest.fn(),
            find: jest.fn(),
        };
        const organizationService = {
            findOne: jest.fn(),
            deleteOne: jest.fn(),
        };
        const teamService = {
            findOne: jest.fn(),
            find: jest.fn(),
            deleteFisically: jest.fn(),
        };
        const teamMembersService = {
            findOne: jest.fn(),
            create: jest.fn(),
            update: jest.fn(),
            findManyByRelations: jest.fn(),
        };
        const profileService = {
            findOne: jest.fn(),
        };
        const authService = {
            createEmailToken: jest.fn(),
        };
        const parametersService = {
            deleteByTeamId: jest.fn(),
        };
        const notificationService = {
            emit: jest.fn(),
        };

        return {
            userService,
            organizationService,
            teamService,
            teamMembersService,
            profileService,
            authService,
            parametersService,
            notificationService,
        };
    };

    const setupDefaultFlow = (
        deps: ReturnType<typeof createDeps>,
        emailVerifiedAt: Date | null = null,
    ) => {
        const user = {
            uuid: 'user-1',
            email: 'dev@kodus.io',
            organization: { uuid: 'org-old' },
            emailVerifiedAt,
        };
        const organization = {
            uuid: 'org-new',
            name: 'Kodus Org',
        };
        const team = { uuid: 'team-1' };

        deps.userService.findOne.mockResolvedValue(user);
        deps.profileService.findOne.mockResolvedValue({ name: 'Dev User' });
        deps.organizationService.findOne.mockResolvedValue(organization);
        deps.teamService.findOne.mockResolvedValue(team);
        deps.teamMembersService.findOne.mockResolvedValue(null);
        deps.teamMembersService.create.mockResolvedValue({ uuid: 'tm-1' });
        deps.userService.find.mockResolvedValue([{}]);
        deps.teamService.find.mockResolvedValue([]);

        return { user, organization, team };
    };

    beforeEach(() => {
        jest.clearAllMocks();
    });

    // Cloud and self-hosted run the same rule: what decides is whether the
    // account proved it owns the email, never the deployment mode.
    it('lets an account that proved its email in as ACTIVE, with no confirmation email', async () => {
        const deps = createDeps();
        const { organization } = setupDefaultFlow(deps, new Date());
        deps.userService.update.mockResolvedValue({
            status: STATUS.ACTIVE,
            toObject: () => ({ status: STATUS.ACTIVE }),
        });

        const useCase = new JoinOrganizationUseCase(
            deps.userService as any,
            deps.organizationService as any,
            deps.teamService as any,
            deps.teamMembersService as any,
            deps.profileService as any,
            deps.authService as any,
            deps.parametersService as any,
            deps.notificationService as any,
            { organizationJoined: jest.fn() } as any,
            joinableOrganizations([{ uuid: 'org-new' }]) as any,
        );
        jest.spyOn(useCase, 'cleanUp').mockResolvedValue(undefined);

        const result = await useCase.execute(
            { userId: 'user-1', organizationId: 'org-new' },
            { uuid: 'user-1', email: 'dev@acme.dev' },
        );

        expect(deps.userService.update).toHaveBeenCalledWith(
            { uuid: 'user-1' },
            {
                role: expect.any(String),
                status: STATUS.ACTIVE,
                organization,
            },
        );
        expect(deps.authService.createEmailToken).not.toHaveBeenCalled();
        expect(deps.notificationService.emit).not.toHaveBeenCalled();
        expect(result).toEqual({ status: STATUS.ACTIVE });
    });

    it('holds an account that never proved its email in PENDING_EMAIL and sends the confirmation', async () => {
        const deps = createDeps();
        const { organization, team } = setupDefaultFlow(deps);
        deps.authService.createEmailToken.mockResolvedValue('email-token');
        deps.userService.update.mockResolvedValue({
            status: STATUS.PENDING_EMAIL,
            toObject: () => ({ status: STATUS.PENDING_EMAIL }),
        });

        const useCase = new JoinOrganizationUseCase(
            deps.userService as any,
            deps.organizationService as any,
            deps.teamService as any,
            deps.teamMembersService as any,
            deps.profileService as any,
            deps.authService as any,
            deps.parametersService as any,
            deps.notificationService as any,
            { organizationJoined: jest.fn() } as any,
            joinableOrganizations([{ uuid: 'org-new' }]) as any,
        );
        jest.spyOn(useCase, 'cleanUp').mockResolvedValue(undefined);

        const result = await useCase.execute(
            { userId: 'user-1', organizationId: 'org-new' },
            { uuid: 'user-1', email: 'dev@acme.dev' },
        );

        expect(deps.userService.update).toHaveBeenCalledWith(
            { uuid: 'user-1' },
            {
                role: expect.any(String),
                status: STATUS.PENDING_EMAIL,
                organization,
            },
        );
        expect(deps.authService.createEmailToken).toHaveBeenCalledWith(
            'user-1',
            'dev@kodus.io',
        );
        expect(deps.notificationService.emit).toHaveBeenCalledWith({
            event: 'auth.email_confirmation',
            payload: {
                token: 'email-token',
                email: 'dev@kodus.io',
                organizationName: 'Kodus Org',
                organizationAndTeamData: {
                    organizationId: 'org-new',
                    teamId: team.uuid,
                },
            },
            organizationId: 'org-new',
            recipients: { kind: 'user', userId: 'user-1' },
        });
        expect(result).toEqual({ status: STATUS.PENDING_EMAIL });
    });

    it('completes the join when removing the organization left behind fails', async () => {
        const deps = createDeps();
        setupDefaultFlow(deps, new Date());
        deps.userService.update.mockResolvedValue({
            status: STATUS.ACTIVE,
            toObject: () => ({ status: STATUS.ACTIVE }),
        });

        const useCase = new JoinOrganizationUseCase(
            deps.userService as any,
            deps.organizationService as any,
            deps.teamService as any,
            deps.teamMembersService as any,
            deps.profileService as any,
            deps.authService as any,
            deps.parametersService as any,
            deps.notificationService as any,
            { organizationJoined: jest.fn() } as any,
            joinableOrganizations([{ uuid: 'org-new' }]) as any,
        );
        jest.spyOn(useCase, 'cleanUp').mockRejectedValue(
            new Error('still referenced from table "notification_deliveries"'),
        );

        await expect(
            useCase.execute(
                { userId: 'user-1', organizationId: 'org-new' },
                { uuid: 'user-1', email: 'dev@acme.dev' },
            ),
        ).resolves.toEqual({ status: STATUS.ACTIVE });
    });

    describe('caller and organization come from the authenticated user', () => {
        const build = (deps: ReturnType<typeof createDeps>, joinable: any) =>
            new JoinOrganizationUseCase(
                deps.userService as any,
                deps.organizationService as any,
                deps.teamService as any,
                deps.teamMembersService as any,
                deps.profileService as any,
                deps.authService as any,
                deps.parametersService as any,
                deps.notificationService as any,
                { organizationJoined: jest.fn() } as any,
                joinable,
            );

        it.each([
            [
                'another user',
                { userId: 'victim', organizationId: 'org-new' },
                [{ uuid: 'org-new' }],
            ],
            [
                'an organization without auto-join for the email domain',
                { userId: 'user-1', organizationId: 'org-private' },
                [{ uuid: 'org-new' }],
            ],
            [
                'any organization when no domain matches',
                { userId: 'user-1', organizationId: 'org-new' },
                [],
            ],
        ])('refuses to move %s', async (_label, body, orgs) => {
            const deps = createDeps();
            setupDefaultFlow(deps);
            const joinable = joinableOrganizations(orgs);
            await expect(
                build(deps, joinable).execute(body as any, {
                    uuid: 'user-1',
                    email: 'dev@acme.dev',
                }),
            ).rejects.toBeInstanceOf(ForbiddenException);
            expect(deps.userService.update).not.toHaveBeenCalled();
            expect(deps.teamMembersService.create).not.toHaveBeenCalled();
            expect(deps.teamMembersService.update).not.toHaveBeenCalled();
        });

        it('checks the domain of the authenticated email, not the body', async () => {
            const deps = createDeps();
            setupDefaultFlow(deps);
            const joinable = joinableOrganizations([]);
            await expect(
                build(deps, joinable).execute(
                    { userId: 'user-1', organizationId: 'org-new' },
                    { uuid: 'user-1', email: 'dev@acme.dev' },
                ),
            ).rejects.toBeInstanceOf(ForbiddenException);
            expect(joinable.execute).toHaveBeenCalledWith('acme.dev', {
                uuid: 'user-1',
                email: 'dev@acme.dev',
            });
        });

        it.each([
            ['an invalid email format', 'not-an-email'],
            ['an email with quotes', '"dev"@acme.dev'],
            ['an email with extra @', 'dev@a@b.dev'],
        ])('refuses to join when actor has %s', async (_label, email) => {
            const deps = createDeps();
            setupDefaultFlow(deps);
            const joinable = joinableOrganizations([{ uuid: 'org-new' }]);

            await expect(
                build(deps, joinable).execute(
                    { userId: 'user-1', organizationId: 'org-new' },
                    { uuid: 'user-1', email },
                ),
            ).rejects.toBeInstanceOf(ForbiddenException);
            expect(joinable.execute).not.toHaveBeenCalled();
            expect(deps.userService.update).not.toHaveBeenCalled();
        });
    });
});
