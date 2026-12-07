import { GetRuntimeEntitlementUseCase } from '../application/use-cases/runtime-entitlement.use-case';
import { runtimeReleaseGate } from './fixtures';

describe('GetRuntimeEntitlementUseCase', () => {
    it("answers the bound gate's decision for the caller's organization", async () => {
        const gate = runtimeReleaseGate((org) => org === 'org-1');
        const useCase = new GetRuntimeEntitlementUseCase(gate);
        await expect(useCase.execute({ user: { organization: { uuid: 'org-1' } } as never })).resolves.toEqual({ enabled: true });
        await expect(useCase.execute({ user: { organization: { uuid: 'org-2' } } as never })).resolves.toEqual({ enabled: false });
        expect(gate.asked).toEqual(['org-1', 'org-2']);
    });

    it('a user without an organization is a no', async () => {
        const gate = runtimeReleaseGate(true);
        await expect(new GetRuntimeEntitlementUseCase(gate).execute({ user: {} })).resolves.toEqual({ enabled: false });
        expect(gate.asked).toEqual([]);
    });

    it('a gate that throws is a no', async () => {
        const gate = { isEnabledFor: async () => { throw new Error('down'); } };
        await expect(new GetRuntimeEntitlementUseCase(gate).execute({ user: { organization: { uuid: 'org-1' } } as never })).resolves.toEqual({ enabled: false });
    });
});
