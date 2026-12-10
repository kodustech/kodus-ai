import { CanActivate, ExecutionContext, Inject, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { IS_PUBLIC_KEY } from '@libs/identity/infrastructure/adapters/services/auth/public.decorator';
import { RUNTIME_RELEASE_GATE, type RuntimeReleaseGate } from '@libs/runtime/api/domain/ports';
import { RUNTIME_PRINCIPAL } from '@libs/runtime/api/infrastructure/runtime-reader.guard';

/**
 * Kody Runtime is a paid add-on in alpha: an org it is not open to (not on the
 * release track, or its license does not grant `kody-runtime`; the bound gate is
 * `libs/ee/runtime/licensed-runtime-release.gate.ts`) gets 404 on every Runtime
 * route, as for another org's object, so the routes do not advertise it. The org
 * comes from whoever the request's auth established: the JWT user, the Runtime
 * reader principal (team key) or the A2A principal.
 * A JWT route always has its user here (the global auth guard runs first): no
 * one authenticated is a 401, someone with no org a 404. On a public route the route's own auth guard sets the
 * principal, so a listing that runs before it (on the class) defers, and the
 * listing after it decides (`__tests__/runtime-release-guard-coverage.spec.ts`
 * holds every route to that). The internal routes a cell calls for a Run already
 * accepted (`internal/runtime`) do not carry it.
 */
@Injectable()
export class RuntimeReleaseGuard implements CanActivate {
    constructor(
        @Inject(RUNTIME_RELEASE_GATE) private readonly release: RuntimeReleaseGate,
        private readonly reflector: Reflector,
    ) {}

    async canActivate(context: ExecutionContext): Promise<boolean> {
        const req = context.switchToHttp().getRequest();
        const organizationId = organizationOf(req);
        if (!organizationId) {
            if (this.isPublic(context)) return true;
            if (!authenticated(req)) throw new UnauthorizedException();
            throw new NotFoundException();
        }
        if (await this.release.isEnabledFor(organizationId)) return true;
        throw new NotFoundException();
    }

    private isPublic(context: ExecutionContext): boolean {
        return this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [context.getHandler(), context.getClass()]) === true;
    }
}

function authenticated(req: any): boolean {
    return !!(req?.user || req?.[RUNTIME_PRINCIPAL] || req?.runtimeA2APrincipal);
}

function organizationOf(req: any): string | undefined {
    const principal = req?.[RUNTIME_PRINCIPAL];
    return (
        principal?.organizationId ??
        principal?.user?.organization?.uuid ??
        req?.runtimeA2APrincipal?.organizationId ??
        req?.user?.organization?.uuid ??
        undefined
    );
}
