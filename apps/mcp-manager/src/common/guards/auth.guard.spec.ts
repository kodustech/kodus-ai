import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { passwordStamp } from '@libs/identity/infrastructure/adapters/services/auth/email-link-token';

import {
    MCP_MANAGER_TOKEN_AUDIENCE,
    MCP_MANAGER_TOKEN_ISSUER,
} from '@libs/mcp-server/utils/mcp-auth.constants';

import {
    assertCanManageIntegrations,
    assertServiceCaller,
    AuthGuard,
    withCredentialsFor,
} from './auth.guard';

describe('mcp-manager AuthGuard', () => {
    const secret = 'orchestrator-secret';
    const jwt = new JwtService({ secret });
    const previousSecret = process.env.API_JWT_SECRET;
    beforeAll(() => {
        process.env.API_JWT_SECRET = secret;
    });
    afterAll(() => {
        process.env.API_JWT_SECRET = previousSecret;
    });

    const account = (overrides: Record<string, unknown> = {}) => ({
        uuid: 'u1',
        role: 'owner',
        status: STATUS.ACTIVE,
        password: 'hash-1',
        organizationId: 'org-1',
        ...overrides,
    });

    const build = (user: unknown = account()) => {
        const reader = { findByUuid: jest.fn().mockResolvedValue(user) };
        return { guard: new AuthGuard(jwt, reader as any), reader };
    };

    const requestWith = (authorization?: string): any => ({
        headers: { authorization },
    });
    const ctx = (request: any) =>
        ({ switchToHttp: () => ({ getRequest: () => request }) }) as any;

    const session = (claims: Record<string, unknown> = {}) =>
        jwt.signAsync(
            {
                organizationId: 'org-1',
                sub: 'u1',
                role: 'owner',
                status: STATUS.ACTIVE,
                pwd: passwordStamp(secret, 'hash-1'),
                ...claims,
            },
            { secret },
        );

    it('rejects a token with an invalid signature', async () => {
        const header = Buffer.from(
            JSON.stringify({ alg: 'HS256', typ: 'JWT' }),
        ).toString('base64url');
        const payload = Buffer.from(
            JSON.stringify({ organizationId: 'org-1' }),
        ).toString('base64url');
        const token = `${header}.${payload}.invalid_signature_aaaaaaaaaaaaaa`;

        await expect(
            build().guard.canActivate(ctx(requestWith(`Bearer ${token}`))),
        ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('rejects a token signed with a different secret', async () => {
        const token = await new JwtService({ secret: 'wrong' }).signAsync(
            { organizationId: 'org-1' },
            { secret: 'wrong' },
        );
        await expect(
            build().guard.canActivate(ctx(requestWith(`Bearer ${token}`))),
        ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('rejects a token with no organizationId', async () => {
        const token = await jwt.signAsync({ sub: 'u1' }, { secret });
        await expect(
            build().guard.canActivate(ctx(requestWith(`Bearer ${token}`))),
        ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('rejects when no Bearer token is present', async () => {
        await expect(
            build().guard.canActivate(ctx(requestWith(undefined))),
        ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    const serviceToken = (options: Record<string, unknown> = {}) =>
        jwt.signAsync(
            { organizationId: 'org-1' },
            {
                secret,
                issuer: MCP_MANAGER_TOKEN_ISSUER,
                audience: MCP_MANAGER_TOKEN_AUDIENCE,
                ...options,
            },
        );

    it('accepts the API token and marks the caller as the service', async () => {
        const { guard, reader } = build();
        const token = await serviceToken();
        const request = requestWith(`Bearer ${token}`);

        await expect(guard.canActivate(ctx(request))).resolves.toBe(true);
        expect(request.organizationId).toBe('org-1');
        expect(request.caller).toEqual({ kind: 'service' });
        expect(reader.findByUuid).not.toHaveBeenCalled();
    });

    it.each([
        [
            'no audience or issuer',
            () => jwt.signAsync({ organizationId: 'org-1' }, { secret }),
        ],
        [
            'another audience',
            () => serviceToken({ audience: 'kodus-mcp-server' }),
        ],
        ['another issuer', () => serviceToken({ issuer: 'kodus-mcp-server' })],
        [
            'an audience and no issuer',
            () =>
                jwt.signAsync(
                    { organizationId: 'org-1' },
                    { secret, audience: MCP_MANAGER_TOKEN_AUDIENCE },
                ),
        ],
    ])('rejects an organization token with %s', async (_label, makeToken) => {
        const { guard, reader } = build();
        const request = requestWith(`Bearer ${await makeToken()}`);

        await expect(guard.canActivate(ctx(request))).rejects.toBeInstanceOf(
            UnauthorizedException,
        );
        expect(reader.findByUuid).not.toHaveBeenCalled();
    });

    it('accepts a session of an active account and binds the caller', async () => {
        const request = requestWith(`Bearer ${await session()}`);

        await expect(build().guard.canActivate(ctx(request))).resolves.toBe(
            true,
        );
        expect(request.organizationId).toBe('org-1');
        expect(request.caller).toEqual({
            kind: 'user',
            userId: 'u1',
            role: 'owner',
        });
    });

    it.each([STATUS.PENDING, STATUS.PENDING_EMAIL])(
        'refuses a session of a %s account',
        async (status) => {
            const request = requestWith(`Bearer ${await session({ status })}`);

            await expect(
                build(account({ status })).guard.canActivate(ctx(request)),
            ).rejects.toBeInstanceOf(ForbiddenException);
        },
    );

    it.each([
        ['an inactive account', account({ status: STATUS.INACTIVE }), {}],
        ['a removed account', account({ status: STATUS.REMOVED }), {}],
        ['a changed password', account({ password: 'hash-2' }), {}],
        ['another organization', account({ organizationId: 'org-2' }), {}],
        ['an unknown account', null, {}],
        [
            'a token without a password stamp issued two days ago',
            account(),
            {
                pwd: undefined,
                iat: Math.floor(Date.now() / 1000) - 2 * 24 * 60 * 60,
            },
        ],
    ])('refuses a session for %s', async (_label, user, claims) => {
        const request = requestWith(`Bearer ${await session(claims)}`);

        await expect(
            build(user).guard.canActivate(ctx(request)),
        ).rejects.toBeInstanceOf(UnauthorizedException);
    });
});

describe('mcp-manager caller access', () => {
    const service: any = { caller: { kind: 'service' } };
    const owner: any = {
        caller: { kind: 'user', userId: 'u1', role: 'owner' },
    };
    const member: any = {
        caller: { kind: 'user', userId: 'u2', role: 'contributor' },
    };

    it('lets only the API read connection configs', () => {
        expect(() => assertServiceCaller(service)).not.toThrow();
        expect(() => assertServiceCaller(owner)).toThrow(ForbiddenException);
        expect(() => assertServiceCaller(member)).toThrow(ForbiddenException);
    });

    it('lets the API and owners manage integrations', () => {
        expect(() => assertCanManageIntegrations(service)).not.toThrow();
        expect(() => assertCanManageIntegrations(owner)).not.toThrow();
        expect(() => assertCanManageIntegrations(member)).toThrow(
            ForbiddenException,
        );
    });

    it('shows header names without values to members who cannot manage integrations', () => {
        const integration = { id: 'i1', headers: { 'X-Token': 'secret' } };

        expect(withCredentialsFor(member, integration)).toEqual({
            id: 'i1',
            headers: { 'X-Token': '' },
        });
        expect(withCredentialsFor(owner, integration)).toBe(integration);
        expect(withCredentialsFor(service, integration)).toBe(integration);
    });
});
