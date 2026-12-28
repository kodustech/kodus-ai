import 'reflect-metadata';

import { BadRequestException, ValidationPipe } from '@nestjs/common';

import { AcceptUserInvitationDto } from '@libs/identity/dtos/accept-user-invitation.dto';
import { SignUpDTO } from '@libs/identity/dtos/create-user-organization.dto';
import { CreateUserOrganizationOAuthDto } from '../create-user-organization-oauth.dto';

import { AuthController } from '../../controllers/auth.controller';
import { OrganizationController } from '../../controllers/organization.controller';
import { UsersController } from '../../controllers/user.controller';
import { API_VALIDATION_PIPE_OPTIONS } from '../../utils/api-validation-pipe';
import {
    ConfirmEmailRequestDto,
    DomainQueryDto,
    EmailQueryDto,
    ForgotPasswordRequestDto,
    LoginRequestDto,
    LogoutRequestDto,
    RefreshTokenRequestDto,
    ResendEmailRequestDto,
    ResetPasswordRequestDto,
    TokenQueryDto,
} from '../auth-requests.dto';

const pipe = new ValidationPipe(API_VALIDATION_PIPE_OPTIONS);

const run = (
    metatype: new () => unknown,
    value: unknown,
    type: 'body' | 'query' = 'body',
) => pipe.transform(value, { type, metatype });

const rejects = (
    metatype: new () => unknown,
    value: unknown,
    type: 'body' | 'query' = 'body',
) =>
    expect(run(metatype, value, type)).rejects.toBeInstanceOf(
        BadRequestException,
    );

const paramType = (proto: object, method: string): unknown =>
    Reflect.getMetadata('design:paramtypes', proto, method)?.[0];

describe('public auth routes are typed with validated schemas', () => {
    // A body typed inline ({ email: string }) has no class behind it, so the
    // global ValidationPipe cannot check it.
    it.each([
        [AuthController.prototype, 'login', LoginRequestDto],
        [AuthController.prototype, 'logout', LogoutRequestDto],
        [AuthController.prototype, 'refresh', RefreshTokenRequestDto],
        [AuthController.prototype, 'forgotPassword', ForgotPasswordRequestDto],
        [AuthController.prototype, 'resetPassword', ResetPasswordRequestDto],
        [AuthController.prototype, 'confirmEmail', ConfirmEmailRequestDto],
        [AuthController.prototype, 'resendEmail', ResendEmailRequestDto],
        [AuthController.prototype, 'checkSSO', DomainQueryDto],
        [UsersController.prototype, 'getEmail', EmailQueryDto],
        [UsersController.prototype, 'getInviteDate', TokenQueryDto],
        [
            OrganizationController.prototype,
            'getOrganizationsByDomain',
            DomainQueryDto,
        ],
    ])('%#: %s uses its schema', (proto, method, dto) => {
        expect(paramType(proto, method as string)).toBe(dto);
    });
});

describe('auth request schemas', () => {
    const huge = 'a'.repeat(5000);

    it('login accepts what the web sends and refuses non-strings', async () => {
        await expect(
            run(LoginRequestDto, { email: 'x@y.z', password: 'p' }),
        ).resolves.toEqual({ email: 'x@y.z', password: 'p' });
        await rejects(LoginRequestDto, { email: ['a@b.c'], password: 'p' });
        // The global pipe converts to the declared type, so an object never
        // reaches the use case as an object.
        await expect(
            run(LoginRequestDto, { email: { $ne: '' }, password: 'p' }),
        ).resolves.toEqual({ email: '[object Object]', password: 'p' });
        await rejects(LoginRequestDto, { email: 'x@y.z', password: huge });
        await rejects(LoginRequestDto, { email: 'x@y.z' });
    });

    it('refresh and logout require a bounded token string', async () => {
        await expect(
            run(RefreshTokenRequestDto, { refreshToken: 't' }),
        ).resolves.toEqual({ refreshToken: 't' });
        await rejects(RefreshTokenRequestDto, { refreshToken: huge });
        await rejects(LogoutRequestDto, {});
    });

    it('forgot and resend require a real address', async () => {
        await expect(
            run(ForgotPasswordRequestDto, { email: 'jane@example.com' }),
        ).resolves.toEqual({ email: 'jane@example.com' });
        await rejects(ForgotPasswordRequestDto, { email: 'not-an-email' });
        await rejects(ForgotPasswordRequestDto, {
            email: 'jane@example.com',
            callbackUrl: 'https://other.example',
        });
        await rejects(ResendEmailRequestDto, { email: ['a@b.c'] });
    });

    it('reset applies the same password rule the reset screen shows', async () => {
        await expect(
            run(ResetPasswordRequestDto, {
                token: 't',
                newPassword: 'NEWPASS1!',
            }),
        ).resolves.toEqual({ token: 't', newPassword: 'NEWPASS1!' });
        await rejects(ResetPasswordRequestDto, {
            token: 't',
            newPassword: 'a',
        });
        await rejects(ResetPasswordRequestDto, {
            token: 't',
            newPassword: `Aa1!${huge}`,
        });
    });

    it('confirm-email requires a token string', async () => {
        await rejects(ConfirmEmailRequestDto, { token: ['a', 'b'] });
        await rejects(ConfirmEmailRequestDto, {});
    });

    it('query lookups refuse repeated keys, empty and oversized values', async () => {
        await expect(
            run(EmailQueryDto, { email: 'jane@exa' }, 'query'),
        ).resolves.toEqual({ email: 'jane@exa' });
        await rejects(EmailQueryDto, { email: ['a@b.c', 'd@e.f'] }, 'query');
        await rejects(EmailQueryDto, { email: '' }, 'query');
        await rejects(DomainQueryDto, { domain: huge }, 'query');
        await rejects(TokenQueryDto, {}, 'query');
    });
});

describe('names on signup and invitation', () => {
    const signUp = {
        name: 'Jane Doe',
        email: 'jane@example.com',
        password: 'Str0ngP@ssw0rd!',
    };
    const invite = {
        token: 't',
        name: 'Jane Doe',
        password: 'Str0ngP@ssw0rd!',
    };

    it('keep accepting real names, including digits used by e2e tenants', async () => {
        await expect(run(SignUpDTO, signUp)).resolves.toMatchObject(signUp);
        await expect(
            run(SignUpDTO, { ...signUp, name: 'e2e-1734567890' }),
        ).resolves.toMatchObject({ name: 'e2e-1734567890' });
        await expect(
            run(AcceptUserInvitationDto, {
                ...invite,
                name: "Zoë O'Neil-Silva",
            }),
        ).resolves.toMatchObject({ name: "Zoë O'Neil-Silva" });
    });

    it.each([
        '<img src=x onerror=alert(1)>',
        'Jane\u0000Doe',
        '',
        'a'.repeat(121),
    ])('refuse %j', async (name) => {
        await rejects(SignUpDTO, { ...signUp, name });
        await rejects(AcceptUserInvitationDto, { ...invite, name });
    });

    it.each([
        '"jane@example.com@"@other.example',
        '"jane@example.com"@other.example',
        'jane@example',
    ])('refuse the address %j', async (email) => {
        await rejects(SignUpDTO, { ...signUp, email });
    });

    it('cap the password length', async () => {
        await rejects(SignUpDTO, {
            ...signUp,
            password: `Aa1!${'a'.repeat(200)}`,
        });
    });
});

describe('OAuth sign-in', () => {
    const body = {
        name: 'Jane Doe',
        email: 'jane@example.com',
        refreshToken: 'provider-token',
    };

    it.each(['github', 'gitlab'])('accepts the provider %s', async (p) => {
        await expect(
            run(CreateUserOrganizationOAuthDto, { ...body, authProvider: p }),
        ).resolves.toMatchObject({ authProvider: p });
    });

    it.each(['google', 'credentials', 'sso', 'bitbucket', ''])(
        'refuses the provider %j',
        async (authProvider) => {
            await rejects(CreateUserOrganizationOAuthDto, {
                ...body,
                authProvider,
            });
        },
    );
});
