import { ForbiddenException } from '@nestjs/common';

import { environment } from '@libs/ee/configs/environment';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';

import {
    DISPOSABLE_EMAIL_ERROR_KEY,
    DISPOSABLE_EMAIL_MESSAGE,
    SignUpUseCase,
} from './signup.use-case';

describe('SignUpUseCase — user status when joining an existing org', () => {
    // Matrix: (CLOUD vs SELF-HOSTED) × (self-claim vs IdP-verified).
    // The owner-create branch (no organizationId) is unconditionally ACTIVE and
    // exercised separately below to lock that contract in.

    let originalCloudMode: boolean;

    const buildDeps = () => {
        const org = { uuid: 'org-1', name: 'Acme' };
        return {
            organizationService: {
                findOne: jest.fn().mockResolvedValue(org),
                createOrganizationWithTenant: jest.fn().mockResolvedValue(org),
            },
            usersService: {
                count: jest.fn().mockResolvedValue(0),
                existsByEmailIgnoringCase: jest.fn().mockResolvedValue(false),
                register: jest.fn().mockImplementation(async (u) => ({
                    ...u,
                    uuid: 'user-1',
                    organization: org,
                    toObject: () => ({
                        ...u,
                        uuid: 'user-1',
                        organization: org,
                    }),
                })),
            },
            teamMembersService: {
                create: jest.fn().mockResolvedValue({ uuid: 'tm-1' }),
            },
            teamService: {
                findOne: jest.fn().mockResolvedValue({ uuid: 'team-1' }),
            },
            createProfileUseCase: { execute: jest.fn() },
            createTeamUseCase: {
                execute: jest.fn().mockResolvedValue({ uuid: 'team-1' }),
            },
            emailService: { createContact: jest.fn() },
            telemetry: { userSignedUp: jest.fn() },
        };
    };

    const buildUseCase = (deps: ReturnType<typeof buildDeps>) =>
        new SignUpUseCase(
            deps.organizationService as any,
            deps.usersService as any,
            deps.teamMembersService as any,
            deps.teamService as any,
            deps.createProfileUseCase as any,
            deps.createTeamUseCase as any,
            deps.emailService as any,
            deps.telemetry as any,
        );

    const runWith = async (
        cloudMode: boolean,
        options?: Parameters<SignUpUseCase['execute']>[1],
    ) => {
        environment.API_CLOUD_MODE = cloudMode;
        const deps = buildDeps();
        await buildUseCase(deps).execute(
            {
                email: 'sso-user@acme.co',
                name: 'SSO User',
                password: 'random-bytes',
            } as any,
            { organizationId: 'org-1', ...options },
        );
        return deps.usersService.register.mock.calls[0][0];
    };

    beforeEach(() => {
        jest.clearAllMocks();
        originalCloudMode = environment.API_CLOUD_MODE;
    });

    afterEach(() => {
        environment.API_CLOUD_MODE = originalCloudMode;
    });

    describe('with options.organizationId (join / SSO path)', () => {
        it('cloud + self-claim → PENDING (must confirm email)', async () => {
            const registered = await runWith(true);
            expect(registered.status).toBe(STATUS.PENDING);
            expect(registered.role).toBe(Role.CONTRIBUTOR);
        });

        it('self-hosted + self-claim → ACTIVE (no email infra)', async () => {
            const registered = await runWith(false);
            expect(registered.status).toBe(STATUS.ACTIVE);
        });

        it('cloud + preVerified (SSO) → ACTIVE (IdP attested)', async () => {
            const registered = await runWith(true, { preVerified: true });
            expect(registered.status).toBe(STATUS.ACTIVE);
        });

        it('self-hosted + preVerified (SSO) → ACTIVE', async () => {
            const registered = await runWith(false, { preVerified: true });
            expect(registered.status).toBe(STATUS.ACTIVE);
        });
    });

    describe('organizationId in the payload', () => {
        // The payload is the public POST /auth/signUp body. Joining an existing
        // organization is only for trusted callers (SSO) through the options,
        // so an id in the payload must never place the account in that org.
        it('is ignored: the account creates its own organization as owner', async () => {
            environment.API_CLOUD_MODE = false;
            const deps = buildDeps();
            deps.organizationService.findOne.mockResolvedValue(null);

            await buildUseCase(deps).execute({
                email: 'outsider@example.com',
                name: 'Outsider',
                password: 'x',
                organizationId: 'org-1',
            } as any);

            expect(deps.organizationService.findOne).not.toHaveBeenCalledWith({
                uuid: 'org-1',
            });
            expect(
                deps.organizationService.createOrganizationWithTenant,
            ).toHaveBeenCalled();
            const registered = deps.usersService.register.mock.calls[0][0];
            expect(registered.role).toBe(Role.OWNER);
        });
    });

    describe('without organizationId (owner self-signup)', () => {
        // This branch is the path 1 case — user creates their own org and is
        // always ACTIVE owner. preVerified / cloud mode shouldn't matter here.
        it('always ACTIVE owner regardless of cloud mode', async () => {
            environment.API_CLOUD_MODE = true;
            const deps = buildDeps();
            deps.organizationService.findOne.mockResolvedValue(null);

            await buildUseCase(deps).execute({
                email: 'owner@acme.co',
                name: 'Owner',
                password: 'random-bytes',
            } as any);

            const registered = deps.usersService.register.mock.calls[0][0];
            expect(registered.status).toBe(STATUS.ACTIVE);
            expect(registered.role).toBe(Role.OWNER);
        });
    });

    describe('team_member membership status (P3 regression)', () => {
        // The `team_member.status` flag controls whether the member shows up
        // in the Workspace members list. It must be active for owners and for
        // trusted provisioning (SSO/preVerified), and must stay inactive for a
        // plain non-owner join — regardless of cloud mode. Guards the
        // `status: isOwner || !!options?.preVerified` rule against regression.
        const membershipStatusFromCreate = (
            deps: ReturnType<typeof buildDeps>,
        ) => deps.teamMembersService.create.mock.calls[0][0].status;

        it('SSO provisioning (preVerified, non-owner) → membership ACTIVE — even in cloud', async () => {
            environment.API_CLOUD_MODE = true;
            const deps = buildDeps();
            await buildUseCase(deps).execute(
                {
                    email: 'sso@acme.com',
                    name: 'SSO User',
                    password: 'x',
                } as any,
                { preVerified: true, organizationId: 'org-1' },
            );
            expect(membershipStatusFromCreate(deps)).toBe(true);
        });

        it('plain non-owner join (no preVerified) → membership INACTIVE — unchanged', async () => {
            environment.API_CLOUD_MODE = true;
            const deps = buildDeps();
            await buildUseCase(deps).execute(
                {
                    email: 'invitee@acme.com',
                    name: 'Invitee',
                    password: 'x',
                } as any,
                { organizationId: 'org-1' },
            );
            expect(membershipStatusFromCreate(deps)).toBe(false);
        });

        it('owner self-signup → membership ACTIVE', async () => {
            const deps = buildDeps();
            deps.organizationService.findOne.mockResolvedValue(null);
            await buildUseCase(deps).execute({
                email: 'owner@acme.com',
                name: 'Owner',
                password: 'x',
            } as any);
            expect(membershipStatusFromCreate(deps)).toBe(true);
        });
    });

    describe('first touch', () => {
        // Attribution is written only in the insert that creates the
        // organization. Joining an existing org (invite, SSO) must never touch
        // it, so the first organization creator's source wins.
        const firstTouch = {
            utm_source: 'google',
            utm_medium: 'cpc',
            utm_campaign: 'test',
            gclid: 'TEST',
            landing_page:
                'https://kodus.io/?utm_source=google&utm_medium=cpc&utm_campaign=test&gclid=TEST&email=jane@acme.com',
            captured_at: new Date().toISOString(),
            email: 'jane@acme.com',
        };

        it('stores the cleaned attribution on the organization it creates', async () => {
            const deps = buildDeps();
            deps.organizationService.findOne.mockResolvedValue(null);

            await buildUseCase(deps).execute({
                email: 'owner@acme.com',
                name: 'Owner',
                password: 'x',
                firstTouch,
            } as any);

            const created =
                deps.organizationService.createOrganizationWithTenant.mock
                    .calls[0][0];
            expect(created.firstTouch).toEqual({
                utm_source: 'google',
                utm_medium: 'cpc',
                utm_campaign: 'test',
                gclid: 'TEST',
                landing_page:
                    'https://kodus.io/?utm_source=google&utm_medium=cpc&utm_campaign=test&gclid=TEST',
                captured_at: firstTouch.captured_at,
            });
        });

        it('creates the organization with NULL attribution when there is none', async () => {
            const deps = buildDeps();
            deps.organizationService.findOne.mockResolvedValue(null);

            await buildUseCase(deps).execute({
                email: 'owner@acme.com',
                name: 'Owner',
                password: 'x',
            } as any);

            const created =
                deps.organizationService.createOrganizationWithTenant.mock
                    .calls[0][0];
            expect(created.firstTouch).toBeNull();
        });

        it('still signs up when the attribution is malformed', async () => {
            const deps = buildDeps();
            deps.organizationService.findOne.mockResolvedValue(null);

            await buildUseCase(deps).execute({
                email: 'owner@acme.com',
                name: 'Owner',
                password: 'x',
                firstTouch: { utm_source: ['x'], referrer: 'javascript:1' },
            } as any);

            const created =
                deps.organizationService.createOrganizationWithTenant.mock
                    .calls[0][0];
            expect(created.firstTouch).toBeNull();
            expect(deps.usersService.register).toHaveBeenCalled();
        });

        it('never writes attribution when joining an existing organization', async () => {
            const deps = buildDeps();

            await buildUseCase(deps).execute(
                {
                    email: 'invitee@acme.com',
                    name: 'Invitee',
                    password: 'x',
                    firstTouch,
                } as any,
                { organizationId: 'org-1' },
            );

            expect(
                deps.organizationService.createOrganizationWithTenant,
            ).not.toHaveBeenCalled();
            const registered = deps.usersService.register.mock.calls[0][0];
            expect(registered.organization).not.toHaveProperty('firstTouch');
        });
    });

    // Cloud signup refuses disposable email domains, in the API itself so
    // every client gets the same rule.
    describe('address shape', () => {
        // The form, an OAuth provider and the organization's IdP all create
        // the account here.
        it.each([
            [false, undefined],
            [true, undefined],
            [true, { preVerified: true, organizationId: 'org-1' }],
            [true, { emailProven: true }],
        ])(
            'refuses an address with more than one @ (cloud=%s, options=%j)',
            async (cloudMode, options) => {
                environment.API_CLOUD_MODE = cloudMode;
                const deps = buildDeps();

                const err = await buildUseCase(deps)
                    .execute(
                        {
                            email: '"dev@acme.dev@"@other.example',
                            name: 'Someone',
                            password: 'Str0ngP@ss!',
                        } as any,
                        options as any,
                    )
                    .catch((e) => e);

                expect(err.getStatus()).toBe(400);
                expect(
                    deps.usersService.existsByEmailIgnoringCase,
                ).not.toHaveBeenCalled();
                expect(deps.usersService.register).not.toHaveBeenCalled();
            },
        );
    });

    describe('disposable email domains', () => {
        const signUp = async (
            cloudMode: boolean,
            email: string,
            options?: Parameters<SignUpUseCase['execute']>[1],
        ) => {
            environment.API_CLOUD_MODE = cloudMode;
            const deps = buildDeps();
            // Owner path: the generated org name must be free.
            if (!options?.organizationId) {
                deps.organizationService.findOne.mockResolvedValue(null);
            }
            const run = buildUseCase(deps).execute(
                { email, name: 'Someone', password: 'Str0ngP@ss!' } as any,
                options,
            );
            return { deps, run };
        };

        it.each([
            'someone@mailinator.com',
            'x@sub.mailinator.com',
            'Someone@MAILINATOR.COM',
        ])('cloud refuses %s before touching the database', async (email) => {
            const { deps, run } = await signUp(true, email);

            const err = await run.catch((e) => e);
            expect(err.getStatus()).toBe(400);
            // The web form keys off error_key to show this on the email field.
            expect(err.getResponse()).toEqual({
                message: DISPOSABLE_EMAIL_MESSAGE,
                error_key: DISPOSABLE_EMAIL_ERROR_KEY,
            });
            expect(
                deps.usersService.existsByEmailIgnoringCase,
            ).not.toHaveBeenCalled();
            expect(deps.usersService.register).not.toHaveBeenCalled();
        });

        it('cloud still accepts an ordinary free mailbox', async () => {
            const { deps, run } = await signUp(true, 'jane@gmail.com');

            await expect(run).resolves.toBeDefined();
            expect(deps.usersService.register).toHaveBeenCalledTimes(1);
            expect(deps.usersService.register.mock.calls[0][0].email).toBe(
                'jane@gmail.com',
            );
        });

        it('cloud refuses it even when an OAuth provider verified the address', async () => {
            const { deps, run } = await signUp(true, 'a@mailinator.com', {
                emailProven: true,
            });

            const err = await run.catch((e) => e);
            expect(err.getResponse()).toEqual({
                message: DISPOSABLE_EMAIL_MESSAGE,
                error_key: DISPOSABLE_EMAIL_ERROR_KEY,
            });
            expect(deps.usersService.register).not.toHaveBeenCalled();
        });

        it('cloud SSO (IdP-attested) is not checked', async () => {
            const { deps, run } = await signUp(true, 'a@mailinator.com', {
                preVerified: true,
                organizationId: 'org-1',
            });

            await expect(run).resolves.toBeDefined();
            expect(deps.usersService.register).toHaveBeenCalledTimes(1);
            expect(deps.usersService.register.mock.calls[0][0].email).toBe(
                'a@mailinator.com',
            );
        });

        it('self-hosted is not checked', async () => {
            const { deps, run } = await signUp(false, 'a@mailinator.com');

            await expect(run).resolves.toBeDefined();
            expect(deps.usersService.register).toHaveBeenCalledTimes(1);
            expect(deps.usersService.register.mock.calls[0][0].email).toBe(
                'a@mailinator.com',
            );
        });
    });

    it('answers a taken email with a 409 the sign-up form recognises', async () => {
        const deps = buildDeps();
        deps.usersService.existsByEmailIgnoringCase.mockResolvedValue(true);

        await expect(
            buildUseCase(deps).execute({
                email: 'dev@acme.com',
                name: 'Dev',
                password: 'x',
            } as any),
        ).rejects.toMatchObject({
            status: 409,
            response: expect.objectContaining({
                error_key: 'DUPLICATE_USER_EMAIL',
            }),
        });
        expect(deps.usersService.register).not.toHaveBeenCalled();
    });

    it('asks for the account in any letter case, with the address as typed', async () => {
        const deps = buildDeps();
        // The stored dev@acme.com matches this input; the repository's
        // integration spec covers the match itself against Postgres.
        deps.usersService.existsByEmailIgnoringCase.mockImplementation(
            async (email) => email.toLowerCase() === 'dev@acme.com',
        );

        await expect(
            buildUseCase(deps).execute({
                email: 'DEV@Acme.com',
                name: 'Dev',
                password: 'x',
            } as any),
        ).rejects.toMatchObject({ status: 409 });
        expect(
            deps.usersService.existsByEmailIgnoringCase,
        ).toHaveBeenCalledWith('DEV@Acme.com');
        expect(deps.usersService.register).not.toHaveBeenCalled();
    });

    it('stops when the account lookup fails, creating nothing', async () => {
        const deps = buildDeps();
        const outage = new Error('statement timeout');
        deps.usersService.existsByEmailIgnoringCase.mockRejectedValue(outage);

        await expect(
            buildUseCase(deps).execute({
                email: 'dev@acme.com',
                name: 'Dev',
                password: 'x',
            } as any),
        ).rejects.toBe(outage);
        expect(
            deps.organizationService.createOrganizationWithTenant,
        ).not.toHaveBeenCalled();
        expect(deps.usersService.register).not.toHaveBeenCalled();
    });

    describe('email proof', () => {
        it('records the proof, without the SSO exemptions, for an OAuth-proven email', async () => {
            const registered = await runWith(true, { emailProven: true });
            expect(registered.emailVerifiedAt).toBeInstanceOf(Date);
            expect(registered.status).toBe(STATUS.ACTIVE);
        });

        it('records the proof only for a caller that vouches for the email', async () => {
            expect(
                (await runWith(false, { preVerified: true })).emailVerifiedAt,
            ).toBeInstanceOf(Date);
            expect((await runWith(false)).emailVerifiedAt).toBeNull();
        });
    });

    describe('invite-only instance (API_SIGNUP_INVITE_ONLY)', () => {
        let saved: string | undefined;
        beforeEach(() => {
            saved = process.env.API_SIGNUP_INVITE_ONLY;
            process.env.API_SIGNUP_INVITE_ONLY = 'true';
        });
        afterEach(() => {
            if (saved === undefined) delete process.env.API_SIGNUP_INVITE_ONLY;
            else process.env.API_SIGNUP_INVITE_ONLY = saved;
        });

        const selfSignUp = (deps: ReturnType<typeof buildDeps>) =>
            buildUseCase(deps).execute({
                email: 'outsider@acme.com',
                name: 'Outsider',
                password: 'x',
            } as any);

        it('refuses an open sign-up once the instance has an account', async () => {
            const deps = buildDeps();
            // No account with this email; the instance has one account.
            deps.usersService.count.mockImplementation(async (filter) =>
                filter?.email ? 0 : 1,
            );

            const refusal = await selfSignUp(deps).catch((e) => e);
            expect(refusal).toBeInstanceOf(ForbiddenException);
            expect(refusal.getResponse()).toEqual({
                message:
                    'Sign-up on this instance is by invitation only. Ask an admin of your organization for an invite.',
                error_key: 'SIGNUP_INVITE_ONLY',
            });
            expect(deps.usersService.register).not.toHaveBeenCalled();
            expect(
                deps.organizationService.createOrganizationWithTenant,
            ).not.toHaveBeenCalled();
        });

        it('lets the first account in, to create the organization', async () => {
            const deps = buildDeps();
            deps.organizationService.findOne.mockResolvedValue(null);

            await selfSignUp(deps);

            expect(deps.usersService.register).toHaveBeenCalledTimes(1);
            expect(
                deps.organizationService.createOrganizationWithTenant,
            ).toHaveBeenCalledTimes(1);
            expect(deps.usersService.register.mock.calls[0][0].role).toBe(
                Role.OWNER,
            );
        });

        it('still provisions SSO accounts into their organization', async () => {
            const deps = buildDeps();
            deps.usersService.count.mockImplementation(async (filter) =>
                filter?.email ? 0 : 5,
            );

            await buildUseCase(deps).execute(
                { email: 'sso@acme.com', name: 'SSO', password: 'x' } as any,
                { preVerified: true, organizationId: 'org-1' },
            );

            expect(deps.usersService.register).toHaveBeenCalledTimes(1);
        });
    });
});
