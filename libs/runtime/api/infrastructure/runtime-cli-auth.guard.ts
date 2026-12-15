import { ExecutionContext, ForbiddenException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

import {
    ITeamCliKeyService,
    TEAM_CLI_KEY_SERVICE_TOKEN,
} from '@libs/organization/domain/team-cli-key/contracts/team-cli-key.service.contract';

import type { RuntimePrincipal } from '../application/run-access.service';
import { RUNTIME_PRINCIPAL } from './runtime-reader.guard';

/**
 * Authenticates the Runtime environment routes (`/runtime/environments`) with the dashboard JWT.
 *
 * A team CLI key (`x-team-key`, or `Bearer kodus_*`) is recognised so it gets a clear answer, and always refused:
 * these routes authorize the caller as an org member through PolicyGuard and the use cases, and a key is not one.
 * A key reaches an environment only through the `/mcp/env` tools (RuntimeEnvToolsService), which check its
 * capability, its team and that its repository list holds every repository of the environment (ADR-057).
 * Never bind `request.user` for a key here: a synthesized member (an owner, before) would reach the whole org.
 */
@Injectable()
export class RuntimeCliOrJwtGuard extends AuthGuard('jwt') {
    constructor(
        @Inject(TEAM_CLI_KEY_SERVICE_TOKEN)
        private readonly teamKeys: Pick<ITeamCliKeyService, 'validateKey'>,
    ) {
        super();
    }

    async canActivate(context: ExecutionContext): Promise<boolean> {
        const request = context.switchToHttp().getRequest();
        const header = request.headers?.['x-team-key'];
        const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers?.authorization ?? '')?.[1];
        const key = (typeof header === 'string' && header) || (bearer?.startsWith('kodus_') ? bearer : undefined);

        if (key) {
            const data = await this.teamKeys.validateKey(key);
            if (!data?.team?.uuid || !data.organization?.uuid) {
                throw new UnauthorizedException('Invalid or revoked team API key');
            }
            const capabilities = data.config?.capabilities ?? [];
            if (!capabilities.length) {
                throw new ForbiddenException('This team key has no Kody Runtime capability');
            }
            throw new ForbiddenException(
                'Kody Runtime environment routes need a dashboard session; a team key reaches its environments through the /mcp/env tools',
            );
        }

        if (request.user) {
            request[RUNTIME_PRINCIPAL] = { kind: 'user', user: request.user } satisfies RuntimePrincipal;
            return true;
        }

        const ok = (await super.canActivate(context)) as boolean;
        if (ok) request[RUNTIME_PRINCIPAL] = { kind: 'user', user: request.user } satisfies RuntimePrincipal;
        return ok;
    }

    handleRequest(err: unknown, user: any) {
        if (err || !user) throw err || new UnauthorizedException('api.users.unauthorized');
        return user;
    }
}
