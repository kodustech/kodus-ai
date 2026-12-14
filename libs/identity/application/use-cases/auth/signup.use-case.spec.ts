import { environment } from '@libs/ee/configs/environment';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';

import { SignupInviteOnlyException } from './signup-policy';
import { SignUpUseCase } from './signup.use-case';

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
                register: jest
                    .fn()
                    .mockImplementation(async (u) => ({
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
    describe('invite-only (API_SIGNUP_INVITE_ONLY)', () => {
        let savedInviteOnly: string | undefined;

        beforeEach(() => {
            savedInviteOnly = process.env.API_SIGNUP_INVITE_ONLY;
            process.env.API_SIGNUP_INVITE_ONLY = 'true';
            environment.API_CLOUD_MODE = false;
        });

        afterEach(() => {
            if (savedInviteOnly === undefined)
                delete process.env.API_SIGNUP_INVITE_ONLY;
            else process.env.API_SIGNUP_INVITE_ONLY = savedInviteOnly;
        });

        // count({}) answers "does the install have any account", count({email})
        // whether this address is taken.
        const withAccounts = (deps: ReturnType<typeof buildDeps>, n: number) =>
            deps.usersService.count.mockImplementation(async (filter) =>
                filter?.email ? 0 : n,
            );

        const publicSignUp = (deps: ReturnType<typeof buildDeps>) =>
            buildUseCase(deps).execute({
                email: 'outsider@acme.dev',
                name: 'Outsider',
                password: 'x',
            } as any);

        it('refuses an account that would create its own organization', async () => {
            const deps = buildDeps();
            withAccounts(deps, 3);
            deps.organizationService.findOne.mockResolvedValue(null);

            await expect(publicSignUp(deps)).rejects.toBeInstanceOf(
                SignupInviteOnlyException,
            );
            expect(deps.usersService.register).not.toHaveBeenCalled();
            expect(
                deps.organizationService.createOrganizationWithTenant,
            ).not.toHaveBeenCalled();
        });

        it('lets the first account of an empty install sign up, so the admin gets in', async () => {
            const deps = buildDeps();
            withAccounts(deps, 0);
            deps.organizationService.findOne.mockResolvedValue(null);

            await publicSignUp(deps);

            expect(deps.usersService.register).toHaveBeenCalled();
        });

        it('still provisions an SSO user into its organization', async () => {
            const deps = buildDeps();
            withAccounts(deps, 3);

            await buildUseCase(deps).execute(
                {
                    email: 'sso@acme.dev',
                    name: 'SSO User',
                    password: 'x',
                } as any,
                { preVerified: true, organizationId: 'org-1' },
            );

            expect(deps.usersService.register).toHaveBeenCalled();
        });

        it('is off unless set to true', async () => {
            process.env.API_SIGNUP_INVITE_ONLY = 'false';
            const deps = buildDeps();
            withAccounts(deps, 3);
            deps.organizationService.findOne.mockResolvedValue(null);

            await publicSignUp(deps);

            expect(deps.usersService.register).toHaveBeenCalled();
        });
    });
});
