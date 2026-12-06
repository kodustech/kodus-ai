import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';
import { RuntimeEnvironmentsController } from '../runtime-environments.controller';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';

const view = jest.fn(),
    change = jest.fn();
const controller = Object.assign(Object.create(RuntimeEnvironmentsController.prototype), {
    configurationUseCase: { view, change },
}) as RuntimeEnvironmentsController;
const req = (kind: string, role = Role.OWNER) =>
    ({
        runtimePrincipal: { kind },
        user: { uuid: 'actor', role, status: STATUS.ACTIVE, organization: { uuid: 'org' } },
    }) as never;

it('refuses a synthetic CLI owner before reading configuration or receiving a write', () => {
    expect(() => controller.configuration(req('team'), 'env')).toThrow(/dashboard/);
    expect(() => controller.createBinding(req('team'), 'env', 'variables', {})).toThrow(/dashboard/);
    expect(view).not.toHaveBeenCalled();
    expect(change).not.toHaveBeenCalled();
});
it('uses the dashboard identity and scopes credential writes to the owner', () => {
    controller.configuration(req('user'), 'env');
    expect(view).toHaveBeenCalledWith(
        expect.objectContaining({ actor: 'actor', organizationId: 'org', environmentId: 'env', credentials: true }),
    );
    controller.configuration(req('user', Role.CONTRIBUTOR), 'env');
    expect(view).toHaveBeenCalledWith(expect.objectContaining({ credentials: false }));
});
