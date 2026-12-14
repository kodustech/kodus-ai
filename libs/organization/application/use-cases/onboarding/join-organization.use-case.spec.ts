import { ForbiddenException } from '@nestjs/common';
import { environment } from '@libs/ee/configs/environment';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { JoinOrganizationUseCase } from './join-organization.use-case';

const joinableOrganizations = (orgs: { uuid: string }[]) => ({
    execute: jest.fn().mockResolvedValue(orgs),
});

describe('JoinOrganizationUseCase', () => {
    let originalCloudMode: boolean;

    const createDeps = () => {
        const userService = {
            findOne: jest.fn(),
            update: jest.fn(),
            find: jest.fn(),
            isEmailVerified: jest.fn(),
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

    const setupDefaultFlow = (deps: ReturnType<typeof createDeps>) => {
        const user = {
            uuid: 'user-1',
            email: 'dev@kodus.io',
            organization: { uuid: 'org-old' },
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
        originalCloudMode = environment.API_CLOUD_MODE;
    });

    afterEach(() => {
        environment.API_CLOUD_MODE = originalCloudMode;
    });

    const EMAIL_ENV_KEYS = [
        'API_NOTIFICATION_EMAIL_PROVIDER',
        'API_SMTP_HOST',
        'RESEND_API_KEY',
    ] as const;
    let savedEmailEnv: Record<string, string | undefined>;

    const setEmailDelivery = (delivery: 'smtp' | 'resend' | 'none') => {
        for (const key of EMAIL_ENV_KEYS) delete process.env[key];
        if (delivery === 'smtp') {
            process.env.API_NOTIFICATION_EMAIL_PROVIDER = 'smtp';
            process.env.API_SMTP_HOST = 'smtp.acme.dev';
        } else if (delivery === 'resend') {
            process.env.RESEND_API_KEY = 're_test';
        } else {
            process.env.API_NOTIFICATION_EMAIL_PROVIDER = 'smtp';
        }
    };

    beforeEach(() => {
        savedEmailEnv = Object.fromEntries(
            EMAIL_ENV_KEYS.map((key) => [key, process.env[key]]),
        );
    });

    afterEach(() => {
        for (const key of EMAIL_ENV_KEYS) {
            if (savedEmailEnv[key] === undefined) delete process.env[key];
            else process.env[key] = savedEmailEnv[key];
        }
    });

    const buildUseCase = (deps: ReturnType<typeof createDeps>) => {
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
        return useCase;
    };

    it.each([
        ['self-hosted', false],
        ['cloud', true],
    ])(
        '%s: a verified address joins as ACTIVE, with no confirmation email',
        async (_mode, cloudMode) => {
            environment.API_CLOUD_MODE = cloudMode;
            setEmailDelivery('resend');

            const deps = createDeps();
            const { organization } = setupDefaultFlow(deps);
            deps.userService.isEmailVerified.mockResolvedValue(true);
            deps.userService.update.mockResolvedValue({
                status: STATUS.ACTIVE,
                toObject: () => ({ status: STATUS.ACTIVE }),
            });

            const result = await buildUseCase(deps).execute(
                { userId: 'user-1', organizationId: 'org-new' },
                { uuid: 'user-1', email: 'dev@acme.dev' },
            );

            expect(deps.userService.isEmailVerified).toHaveBeenCalledWith(
                'user-1',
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
        },
    );

    describe('an address nobody verified does not join', () => {
        const expectNoJoin = (deps: ReturnType<typeof createDeps>) => {
            expect(deps.userService.update).not.toHaveBeenCalled();
            expect(deps.teamMembersService.create).not.toHaveBeenCalled();
            expect(deps.teamMembersService.update).not.toHaveBeenCalled();
        };

        it.each([
            ['self-hosted with SMTP', false, 'smtp' as const],
            ['cloud', true, 'resend' as const],
        ])(
            '%s: mails a confirmation link and refuses until it is opened',
            async (_mode, cloudMode, delivery) => {
                environment.API_CLOUD_MODE = cloudMode;
                setEmailDelivery(delivery);

                const deps = createDeps();
                setupDefaultFlow(deps);
                deps.userService.isEmailVerified.mockResolvedValue(false);
                deps.authService.createEmailToken.mockResolvedValue(
                    'email-token',
                );

                const error = await buildUseCase(deps)
                    .execute(
                        { userId: 'user-1', organizationId: 'org-new' },
                        { uuid: 'user-1', email: 'dev@acme.dev' },
                    )
                    .catch((e) => e);

                expect(error).toBeInstanceOf(ForbiddenException);
                expect(error.getResponse()).toMatchObject({
                    error_key: 'EMAIL_CONFIRMATION_SENT',
                });
                expectNoJoin(deps);
                expect(deps.authService.createEmailToken).toHaveBeenCalledWith(
                    'user-1',
                    'dev@kodus.io',
                );
                // Sent from the caller's own organization: they are not a
                // member of the one they asked to join.
                expect(deps.notificationService.emit).toHaveBeenCalledWith({
                    event: 'auth.email_confirmation',
                    payload: {
                        token: 'email-token',
                        email: 'dev@kodus.io',
                        organizationName: 'Kodus Org',
                        organizationAndTeamData: { organizationId: 'org-old' },
                    },
                    organizationId: 'org-old',
                    recipients: { kind: 'user', userId: 'user-1' },
                });
            },
        );

        it.each([
            ['SMTP selected without a host', 'none' as const],
            ['no Resend key', 'unset' as const],
        ])(
            'self-hosted with %s: refuses and says how to verify instead',
            async (_label, delivery) => {
                environment.API_CLOUD_MODE = false;
                if (delivery === 'none') setEmailDelivery('none');
                else for (const key of EMAIL_ENV_KEYS) delete process.env[key];

                const deps = createDeps();
                setupDefaultFlow(deps);
                deps.userService.isEmailVerified.mockResolvedValue(false);

                const error = await buildUseCase(deps)
                    .execute(
                        { userId: 'user-1', organizationId: 'org-new' },
                        { uuid: 'user-1', email: 'dev@acme.dev' },
                    )
                    .catch((e) => e);

                expect(error).toBeInstanceOf(ForbiddenException);
                expect(error.getResponse()).toMatchObject({
                    error_key: 'EMAIL_NOT_VERIFIED',
                    message: expect.stringContaining('GitHub or GitLab'),
                });
                expectNoJoin(deps);
                expect(
                    deps.authService.createEmailToken,
                ).not.toHaveBeenCalled();
                expect(deps.notificationService.emit).not.toHaveBeenCalled();
            },
        );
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
            expect(joinable.execute).toHaveBeenCalledWith(
                'acme.dev',
                'dev@acme.dev',
            );
        });
    });
});
