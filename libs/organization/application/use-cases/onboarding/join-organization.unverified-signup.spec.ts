import { ForbiddenException } from '@nestjs/common';

import { AuthProvider } from '@libs/core/domain/enums/auth-provider.enum';
import { OrganizationParametersKey } from '@libs/core/domain/enums';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { environment } from '@libs/ee/configs/environment';
import { OAuthLoginUseCase } from '@libs/identity/application/use-cases/auth/oauth-login.use-case';
import { SignUpUseCase } from '@libs/identity/application/use-cases/auth/signup.use-case';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';

import { GetOrganizationsByDomainUseCase } from '../organization/get-organizations-domain.use-case';
import { JoinOrganizationUseCase } from './join-organization.use-case';

/**
 * The path from sign-up to an organization that auto-joins an email domain,
 * with the real sign-up, domain lookup and join: an account anyone can create
 * by typing an address at the domain must not land in the organization until
 * the address is shown to be theirs.
 */
describe('Sign-up with an address at an auto-join domain', () => {
    const ORG = {
        uuid: 'org-acme',
        name: 'Acme',
        user: [{ role: Role.OWNER, email: 'owner@acme.dev' }],
    };
    const EMAIL_ENV_KEYS = [
        'API_NOTIFICATION_EMAIL_PROVIDER',
        'API_SMTP_HOST',
        'RESEND_API_KEY',
        'API_SIGNUP_INVITE_ONLY',
    ] as const;

    let savedEnv: Record<string, string | undefined>;
    let originalCloudMode: boolean;

    beforeEach(() => {
        originalCloudMode = environment.API_CLOUD_MODE;
        environment.API_CLOUD_MODE = false;
        savedEnv = Object.fromEntries(
            EMAIL_ENV_KEYS.map((key) => [key, process.env[key]]),
        );
        for (const key of EMAIL_ENV_KEYS) delete process.env[key];
    });

    afterEach(() => {
        environment.API_CLOUD_MODE = originalCloudMode;
        for (const key of EMAIL_ENV_KEYS) {
            if (savedEnv[key] === undefined) delete process.env[key];
            else process.env[key] = savedEnv[key];
        }
    });

    const buildWorld = () => {
        const users = new Map<string, any>();
        const usersService = {
            count: jest.fn(
                async (filter: { email?: string }) =>
                    [...users.values()].filter(
                        (u) => !filter?.email || u.email === filter.email,
                    ).length,
            ),
            register: jest.fn(async (user: any) => {
                const record = {
                    ...user,
                    uuid: `user-${users.size + 1}`,
                    emailVerifiedAt: null,
                };
                users.set(record.uuid, record);
                return { ...record, toObject: () => ({ ...record }) };
            }),
            findOne: jest.fn(async ({ uuid }: { uuid: string }) =>
                users.get(uuid),
            ),
            find: jest.fn(async () => []),
            update: jest.fn(async ({ uuid }: { uuid: string }, data: any) => {
                Object.assign(users.get(uuid), data);
                return { toObject: () => ({ ...users.get(uuid) }) };
            }),
            isEmailVerified: jest.fn(
                async (uuid: string) => !!users.get(uuid)?.emailVerifiedAt,
            ),
            markEmailVerified: jest.fn(async (uuid: string, email: string) => {
                const user = users.get(uuid);
                if (
                    user &&
                    !user.emailVerifiedAt &&
                    user.email.toLowerCase() === email.toLowerCase()
                ) {
                    user.emailVerifiedAt = new Date();
                }
            }),
        };

        const organizationService = {
            findOne: jest.fn(async (filter: { uuid?: string }) =>
                filter.uuid === ORG.uuid ? ORG : null,
            ),
            createOrganizationWithTenant: jest.fn(async (org: any) => ({
                ...org,
                uuid: 'org-own',
            })),
            deleteOne: jest.fn(),
        };
        const teamMembersService = {
            create: jest.fn().mockResolvedValue({ uuid: 'tm-own' }),
            findOne: jest.fn().mockResolvedValue({ uuid: 'tm-own' }),
            update: jest.fn(),
            findManyByRelations: jest.fn().mockResolvedValue([]),
        };
        const teamService = {
            findOne: jest.fn().mockResolvedValue({ uuid: 'team-acme' }),
            find: jest.fn().mockResolvedValue([]),
            deleteFisically: jest.fn(),
        };
        const notificationService = { emit: jest.fn() };
        const authService = {
            createEmailToken: jest.fn().mockResolvedValue('email-token'),
            verifyOAuthProviderEmail: jest.fn(),
            validateUser: jest.fn(async ({ email }: { email: string }) =>
                [...users.values()].find((u) => u.email === email),
            ),
            login: jest.fn().mockResolvedValue({
                accessToken: 'a',
                refreshToken: 'r',
            }),
        };

        const signUp = new SignUpUseCase(
            organizationService as any,
            usersService as any,
            teamMembersService as any,
            teamService as any,
            { execute: jest.fn() } as any,
            {
                execute: jest.fn().mockResolvedValue({ uuid: 'team-own' }),
            } as any,
            { createContact: jest.fn() } as any,
            { userSignedUp: jest.fn() } as any,
        );

        const oauthLogin = new OAuthLoginUseCase(
            authService as any,
            signUp,
            { userLoggedIn: jest.fn() } as any,
            usersService as any,
        );

        const join = new JoinOrganizationUseCase(
            usersService as any,
            organizationService as any,
            teamService as any,
            teamMembersService as any,
            {
                findOne: jest.fn().mockResolvedValue({ name: 'Mallory' }),
            } as any,
            authService as any,
            { deleteByTeamId: jest.fn() } as any,
            notificationService as any,
            { organizationJoined: jest.fn() } as any,
            new GetOrganizationsByDomainUseCase(
                organizationService as any,
                {
                    findByKeyAndValue: jest.fn().mockResolvedValue([
                        {
                            configKey:
                                OrganizationParametersKey.AUTO_JOIN_CONFIG,
                            configValue: {
                                enabled: true,
                                domains: ['acme.dev'],
                            },
                            organization: { uuid: ORG.uuid },
                        },
                    ]),
                } as any,
            ),
        );

        return {
            users,
            usersService,
            teamMembersService,
            notificationService,
            authService,
            signUp,
            oauthLogin,
            join,
        };
    };

    const signUpAs = async (
        world: ReturnType<typeof buildWorld>,
        email: string,
    ) =>
        world.signUp.execute({
            email,
            name: 'Mallory',
            password: 'Typed-1-password',
        } as any);

    const expectOutside = (
        world: ReturnType<typeof buildWorld>,
        uuid: string,
    ) => {
        const user = world.users.get(uuid);
        expect(user.organization.uuid).toBe('org-own');
        expect(user.role).toBe(Role.OWNER);
        expect(world.teamMembersService.update).not.toHaveBeenCalled();
    };

    it('does not join on a self-hosted server that cannot send email', async () => {
        const world = buildWorld();
        const account = await signUpAs(world, 'ceo@acme.dev');

        // The sign-up itself vouches for nothing.
        expect(world.usersService.markEmailVerified).not.toHaveBeenCalled();

        const error = await world.join
            .execute(
                { userId: account.uuid, organizationId: ORG.uuid },
                { uuid: account.uuid, email: account.email },
            )
            .catch((e) => e);

        expect(error).toBeInstanceOf(ForbiddenException);
        expect(error.getResponse()).toMatchObject({
            error_key: 'EMAIL_NOT_VERIFIED',
        });
        expectOutside(world, account.uuid);
        expect(world.notificationService.emit).not.toHaveBeenCalled();
    });

    it('does not join on a server with SMTP: the link goes to the mailbox, not to the caller', async () => {
        process.env.API_NOTIFICATION_EMAIL_PROVIDER = 'smtp';
        process.env.API_SMTP_HOST = 'smtp.acme.dev';
        const world = buildWorld();
        const account = await signUpAs(world, 'ceo@acme.dev');

        const error = await world.join
            .execute(
                { userId: account.uuid, organizationId: ORG.uuid },
                { uuid: account.uuid, email: account.email },
            )
            .catch((e) => e);

        expect(error).toBeInstanceOf(ForbiddenException);
        expect(error.getResponse()).toMatchObject({
            error_key: 'EMAIL_CONFIRMATION_SENT',
        });
        expectOutside(world, account.uuid);
        expect(world.notificationService.emit).toHaveBeenCalledWith(
            expect.objectContaining({
                payload: expect.objectContaining({
                    email: 'ceo@acme.dev',
                    token: 'email-token',
                }),
                recipients: { kind: 'user', userId: account.uuid },
            }),
        );
    });

    it('does not join after a GitLab sign-in whose address GitLab never confirmed', async () => {
        const world = buildWorld();
        const account = await signUpAs(world, 'ceo@acme.dev');
        world.authService.verifyOAuthProviderEmail.mockResolvedValue({
            email: 'ceo@acme.dev',
            name: 'Mallory',
            emailVerified: false,
        });

        await world.oauthLogin.execute(
            'Mallory',
            'ceo@acme.dev',
            'gitlab-token',
            AuthProvider.GITLAB,
        );

        await expect(
            world.join.execute(
                { userId: account.uuid, organizationId: ORG.uuid },
                { uuid: account.uuid, email: account.email },
            ),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expectOutside(world, account.uuid);
    });

    it('joins once a provider sign-in vouched for the address', async () => {
        const world = buildWorld();
        world.authService.verifyOAuthProviderEmail.mockResolvedValue({
            email: 'dev@acme.dev',
            name: 'Dev',
            emailVerified: true,
        });

        // First sign-in with GitHub creates the account and vouches for it.
        await world.oauthLogin.execute(
            'Dev',
            'dev@acme.dev',
            'github-token',
            AuthProvider.GITHUB,
        );
        const [account] = [...world.users.values()];

        await world.join.execute(
            { userId: account.uuid, organizationId: ORG.uuid },
            { uuid: account.uuid, email: account.email },
        );

        const joined = world.users.get(account.uuid);
        expect(joined.organization).toBe(ORG);
        expect(joined.role).toBe(Role.CONTRIBUTOR);
        expect(joined.status).toBe(STATUS.ACTIVE);
    });
});
