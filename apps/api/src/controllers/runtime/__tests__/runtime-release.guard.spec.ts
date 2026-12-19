import 'reflect-metadata';

import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

import { IS_PUBLIC_KEY } from '@libs/identity/infrastructure/adapters/services/auth/public.decorator';
import { RUNTIME_PRINCIPAL } from '@libs/runtime/api/infrastructure/runtime-reader.guard';

import { RuntimeReleaseGuard } from '../runtime-release.guard';

const ORG = 'org-1';

class Routes {
    jwt() {}
    open() {}
}
Reflect.defineMetadata(IS_PUBLIC_KEY, true, Routes.prototype.open);

const context = (req: unknown, handler: () => void = Routes.prototype.jwt) =>
    ({ switchToHttp: () => ({ getRequest: () => req }), getHandler: () => handler, getClass: () => Routes }) as any;

const make = (enabled: boolean) => {
    const release = { isEnabledFor: jest.fn(async () => enabled) };
    return { guard: new RuntimeReleaseGuard(release, new Reflector()), release };
};

describe('RuntimeReleaseGuard', () => {
    it('lets an organization the Runtime is open to through', async () => {
        const { guard, release } = make(true);
        await expect(guard.canActivate(context({ user: { organization: { uuid: ORG } } }))).resolves.toBe(true);
        expect(release.isEnabledFor).toHaveBeenCalledWith(ORG);
    });

    it('answers 404 to an organization it is not open to (not released, or not licensed)', async () => {
        const { guard } = make(false);
        await expect(guard.canActivate(context({ user: { organization: { uuid: ORG } } }))).rejects.toBeInstanceOf(NotFoundException);
    });

    it('reads the org from the Runtime reader principal and the A2A principal too', async () => {
        const { guard, release } = make(true);
        await guard.canActivate(context({ [RUNTIME_PRINCIPAL]: { organizationId: 'org-key' } }));
        await guard.canActivate(context({ runtimeA2APrincipal: { organizationId: 'org-a2a' } }));
        expect(release.isEnabledFor.mock.calls).toEqual([['org-key'], ['org-a2a']]);
    });

    it('a non-public route whose request carries no organization is refused, never let through', async () => {
        const { guard, release } = make(true);
        // Nobody authenticated: an auth failure, as the global guard would answer.
        await expect(guard.canActivate(context({}))).rejects.toBeInstanceOf(UnauthorizedException);
        // Someone authenticated, with no organization: nothing to open.
        await expect(guard.canActivate(context({ user: {} }))).rejects.toBeInstanceOf(NotFoundException);
        expect(release.isEnabledFor).not.toHaveBeenCalled();
    });

    it('on a public route with no principal yet, it leaves the decision to its listing after the route auth guard', async () => {
        const { guard, release } = make(false);
        await expect(guard.canActivate(context({}, Routes.prototype.open))).resolves.toBe(true);
        expect(release.isEnabledFor).not.toHaveBeenCalled();
    });

    it('on a public route once the auth guard set the principal, it decides', async () => {
        const { guard } = make(false);
        await expect(guard.canActivate(context({ [RUNTIME_PRINCIPAL]: { organizationId: ORG } }, Routes.prototype.open))).rejects.toBeInstanceOf(NotFoundException);
    });
});
