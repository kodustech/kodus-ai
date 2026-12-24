import {
    CanActivate,
    ExecutionContext,
    Inject,
    Injectable,
    NotFoundException,
    UnauthorizedException,
} from '@nestjs/common';

import {
    RUNTIME_RELEASE_GATE,
    type RuntimeReleaseGate,
} from '@libs/runtime/api/domain/ports';
import { DeepScanGate } from '@libs/security-scan/application/deep-scan.gate';

/**
 * The repositories of a team key serve two products: the Runtime
 * capabilities and the deep scan release gate (`securityGate:read`). Either
 * one being open to the organization opens the route; with neither it answers
 * 404, as the Runtime routes do. What the key then reads is still decided by
 * each product's own route.
 */
@Injectable()
export class KeyRepositoriesGuard implements CanActivate {
    constructor(
        @Inject(RUNTIME_RELEASE_GATE)
        private readonly runtime: RuntimeReleaseGate,
        private readonly deepScan: DeepScanGate,
    ) {}

    async canActivate(context: ExecutionContext): Promise<boolean> {
        const { user } = context.switchToHttp().getRequest();
        if (!user) throw new UnauthorizedException();
        const organizationId = user.organization?.uuid;
        if (
            organizationId &&
            ((await this.runtime.isEnabledFor(organizationId)) ||
                (await this.deepScan.isEnabledFor(organizationId)))
        )
            return true;
        throw new NotFoundException();
    }
}
