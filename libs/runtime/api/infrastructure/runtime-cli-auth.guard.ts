import { ExecutionContext, ForbiddenException, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';
import {
    ITeamCliKeyService,
    TEAM_CLI_KEY_SERVICE_TOKEN,
} from '@libs/organization/domain/team-cli-key/contracts/team-cli-key.service.contract';

import type { RuntimePrincipal } from '../application/run-access.service';
import { RUNTIME_PRINCIPAL } from './runtime-reader.guard';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SYNTHETIC_TEAM_KEY_USER_UUID = '00000000-0000-0000-0000-000000000000';

/**
 * Authenticates Runtime environment routes with either the dashboard JWT or a
 * team CLI key (`x-team-key`, or `Bearer kodus_*`).
 *
 * When a team key is used, it validates the key, enforces read/write capability
 * if capabilities are configured on the key, and binds the org/team context on
 * `request.user` and `request[RUNTIME_PRINCIPAL]`.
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
            const method = String(request.method ?? 'GET').toUpperCase();
            if (capabilities.length > 0) {
                const allowed = READ_METHODS.has(method)
                    ? capabilities.some((c) => c === 'env:exec' || c === 'env:fix' || c === 'runs:read')
                    : capabilities.includes('env:fix');
                if (!allowed) {
                    throw new ForbiddenException(
                        READ_METHODS.has(method)
                            ? 'Team API key lacks permission to read Runtime environments'
                            : 'Team API key lacks env:fix capability to modify Runtime environments',
                    );
                }
            }
            const principal: RuntimePrincipal = {
                kind: 'team_key',
                keyId: data.keyId,
                organizationId: data.organization.uuid,
                teamId: data.team.uuid,
                capabilities,
                repositoryIds: data.config?.repositoryIds ?? [],
            };
            request[RUNTIME_PRINCIPAL] = principal;
            request.user = {
                // PermissionsAbilityFactory queries permissions by user.uuid (a Postgres UUID column),
                // so a non-UUID synthetic prefix like `team-key:...` throws invalid input syntax for type uuid.
                uuid: UUID_RE.test(data.keyId) ? data.keyId : SYNTHETIC_TEAM_KEY_USER_UUID,
                role: Role.OWNER,
                status: STATUS.ACTIVE,
                organization: { uuid: data.organization.uuid },
                teams: [{ uuid: data.team.uuid }],
            };
            return true;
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
