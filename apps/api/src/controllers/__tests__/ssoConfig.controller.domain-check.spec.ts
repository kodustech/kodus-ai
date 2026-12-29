import 'reflect-metadata';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import {
    Action,
    ResourceType,
} from '@libs/identity/domain/permissions/enums/permissions.enum';

import { SSOConfigController } from '../ssoConfig.controller';

/**
 * The domain check route looks up the DNS record of the domain for the
 * organization of the session, and needs the right to create organization
 * settings.
 */
describe('SSOConfigController domain-verification/check', () => {
    const make = (user: any) => {
        const service = {
            checkDomainVerification: jest.fn().mockResolvedValue({ ok: true }),
        };
        const controller = new SSOConfigController(
            {} as any,
            {} as any,
            {} as any,
            service as any,
            {} as any,
            { user } as any,
        );
        return { controller, service };
    };

    it('checks the domain of the body for the session organization and user', async () => {
        const { controller, service } = make({
            email: 'admin@acme.test',
            organization: { uuid: 'org-1' },
        });

        await expect(
            controller.checkDomainVerification({ domain: 'acme.test' }),
        ).resolves.toEqual({ ok: true });

        expect(service.checkDomainVerification).toHaveBeenCalledWith({
            organizationId: 'org-1',
            domain: 'acme.test',
            requestedBy: 'admin@acme.test',
        });
    });

    it('refuses a session without an organization, and checks nothing', async () => {
        const { controller, service } = make({ email: 'a@acme.test' });

        await expect(
            controller.checkDomainVerification({ domain: 'acme.test' }),
        ).rejects.toThrow('Organization not found');
        expect(service.checkDomainVerification).not.toHaveBeenCalled();
    });

    it('requires Create on OrganizationSettings, for an active user', () => {
        const handlers = Reflect.getMetadata(
            'check_policy',
            SSOConfigController.prototype.checkDomainVerification,
        ) as Array<(ability: unknown, request: unknown) => boolean>;
        expect(handlers).toHaveLength(1);

        const can = jest.fn().mockReturnValue(true);
        const request = (status: STATUS) => ({
            user: { status, organization: { uuid: 'org-1' } },
        });

        expect(handlers[0]({ can }, request(STATUS.ACTIVE))).toBe(true);
        expect(can).toHaveBeenCalledWith(
            Action.Create,
            ResourceType.OrganizationSettings,
        );
        expect(handlers[0]({ can }, request(STATUS.INACTIVE))).toBe(false);
        expect(
            handlers[0]({ can: () => false }, request(STATUS.ACTIVE)),
        ).toBe(false);
    });
});
