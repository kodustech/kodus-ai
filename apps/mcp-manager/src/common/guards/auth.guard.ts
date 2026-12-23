import {
    CanActivate,
    ExecutionContext,
    ForbiddenException,
    Injectable,
    UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { FastifyRequest } from 'fastify';

import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';
import { sessionMatchesUser } from '@libs/identity/domain/auth/session-claims';
import { statusCanUseApp } from '@libs/identity/domain/user/user-status-access';

import {
    MCP_MANAGER_TOKEN_AUDIENCE,
    MCP_MANAGER_TOKEN_ISSUER,
} from '@libs/mcp-server/utils/mcp-auth.constants';

import { withoutHeaderValues } from '../../modules/integrations/header-values';
import { SessionUserReader } from '../auth/session-user.reader';

/**
 * Who made the request: the API itself (a token it signs with only an
 * organizationId), or a dashboard session forwarded by the web.
 */
export type McpCaller =
    { kind: 'service' } | { kind: 'user'; userId: string; role: string };

declare module 'fastify' {
    interface FastifyRequest {
        organizationId?: string;
        caller?: McpCaller;
    }
}

function isServiceToken(decoded: { aud?: unknown; iss?: unknown }): boolean {
    const audiences = Array.isArray(decoded.aud) ? decoded.aud : [decoded.aud];
    return (
        decoded.iss === MCP_MANAGER_TOKEN_ISSUER &&
        audiences.includes(MCP_MANAGER_TOKEN_AUDIENCE)
    );
}

@Injectable()
export class AuthGuard implements CanActivate {
    constructor(
        private readonly jwtService: JwtService,
        private readonly sessionUsers: SessionUserReader,
    ) {}

    async canActivate(context: ExecutionContext): Promise<boolean> {
        const request = context.switchToHttp().getRequest<FastifyRequest>();

        let decoded: any;
        try {
            const token = this.extractTokenFromHeader(request.headers);
            if (!token) {
                throw new UnauthorizedException('No token provided');
            }
            // Verify the signature (and expiry) against the orchestrator's JWT
            // secret, the same key that minted this token.
            decoded = await this.jwtService.verifyAsync(token);
        } catch {
            throw new UnauthorizedException('Invalid token');
        }

        if (
            !decoded ||
            typeof decoded !== 'object' ||
            typeof decoded.organizationId !== 'string' ||
            decoded.organizationId.length === 0
        ) {
            throw new UnauthorizedException('Invalid token');
        }

        if (decoded.sub === undefined) {
            if (!isServiceToken(decoded)) {
                throw new UnauthorizedException('Invalid token');
            }
            request.organizationId = decoded.organizationId;
            request.caller = { kind: 'service' };
            return true;
        }

        // A dashboard session follows the same rules as on the API: the
        // account still matches the token, belongs to the token's
        // organization, and may use the app.
        const user =
            typeof decoded.sub === 'string'
                ? await this.sessionUsers.findByUuid(decoded.sub)
                : undefined;
        if (
            !user ||
            user.organizationId !== decoded.organizationId ||
            !sessionMatchesUser(decoded, user, process.env.API_JWT_SECRET ?? '')
        ) {
            throw new UnauthorizedException('Invalid token');
        }
        if (!statusCanUseApp(user.status)) {
            throw new ForbiddenException('api.users.email_not_confirmed');
        }

        request.organizationId = decoded.organizationId;
        request.caller = { kind: 'user', userId: user.uuid, role: user.role };
        return true;
    }

    private extractTokenFromHeader(
        headers: FastifyRequest['headers'],
    ): string | undefined {
        const authHeader = headers.authorization;
        const [type, token] = authHeader?.split(' ') ?? [];
        return type === 'Bearer' ? token : undefined;
    }
}

/** Only the API reads stored credentials to call an integration. */
export function assertServiceCaller(request: FastifyRequest): void {
    if (request.caller?.kind !== 'service') {
        throw new ForbiddenException('Not available to this caller');
    }
}

/**
 * Integrations are managed by the API and by the accounts allowed to manage
 * them in the app (owners).
 */
export function canManageIntegrations(request: FastifyRequest): boolean {
    const caller = request.caller;
    return (
        caller?.kind === 'service' ||
        (caller?.kind === 'user' && caller.role === Role.OWNER)
    );
}

export function assertCanManageIntegrations(request: FastifyRequest): void {
    if (!canManageIntegrations(request)) {
        throw new ForbiddenException('Not available to this caller');
    }
}

/**
 * Custom headers of an integration may hold credentials: callers that cannot
 * manage integrations see the header names with empty values.
 */
export function withCredentialsFor<T>(
    request: FastifyRequest,
    integration: T,
): T {
    if (canManageIntegrations(request) || !integration) {
        return integration;
    }
    const headers = (integration as any).headers;
    if (!headers || typeof headers !== 'object') {
        return integration;
    }
    return { ...integration, headers: withoutHeaderValues(headers) };
}
