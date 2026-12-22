import { GetRuntimeEntitlementUseCase } from '../application/use-cases/runtime-entitlement.use-case';
import { runtimeReleaseGate } from './fixtures';

const withOrg = (uuid: string) => ({ user: { organization: { uuid } } as never });
const throwing = { isEnabledFor: async (): Promise<boolean> => { throw new Error('down'); } };

describe('GetRuntimeEntitlementUseCase', () => {
    it("answers the bound gate's decision for the caller's organization, and whether it is released to it", async () => {
        const gate = runtimeReleaseGate((org) => org === 'org-1');
        const release = runtimeReleaseGate((org) => org === 'org-1' || org === 'org-2');
        const useCase = new GetRuntimeEntitlementUseCase(gate, release);
        await expect(useCase.execute(withOrg('org-1'))).resolves.toEqual({ enabled: true, released: true });
        // Released without a license: the web shows it locked.
        await expect(useCase.execute(withOrg('org-2'))).resolves.toEqual({ enabled: false, released: true });
        expect(gate.asked).toEqual(['org-1', 'org-2']);
        expect(release.asked).toEqual(['org-1', 'org-2']);
    });

    it('an org the Runtime is not released to is neither, and the full gate is not asked', async () => {
        const gate = runtimeReleaseGate(true);
        const release = runtimeReleaseGate(false);
        await expect(new GetRuntimeEntitlementUseCase(gate, release).execute(withOrg('org-3'))).resolves.toEqual({ enabled: false, released: false });
        expect(gate.asked).toEqual([]);
    });

    it('a user without an organization is a no on both', async () => {
        const gate = runtimeReleaseGate(true);
        const release = runtimeReleaseGate(true);
        await expect(new GetRuntimeEntitlementUseCase(gate, release).execute({ user: {} })).resolves.toEqual({ enabled: false, released: false });
        expect(gate.asked).toEqual([]);
        expect(release.asked).toEqual([]);
    });

    it('a release check that throws is a no on both', async () => {
        const gate = runtimeReleaseGate(true);
        await expect(new GetRuntimeEntitlementUseCase(gate, throwing).execute(withOrg('org-1'))).resolves.toEqual({ enabled: false, released: false });
        expect(gate.asked).toEqual([]);
    });

    it('a gate that throws is not enabled, and stays released', async () => {
        await expect(new GetRuntimeEntitlementUseCase(throwing, runtimeReleaseGate(true)).execute(withOrg('org-1'))).resolves.toEqual({ enabled: false, released: true });
    });

    it('never answers enabled for an org it says is not released', async () => {
        // A gate that (wrongly) says yes while the release check says no: the release wins.
        const useCase = new GetRuntimeEntitlementUseCase(runtimeReleaseGate(true), runtimeReleaseGate(false));
        await expect(useCase.execute(withOrg('org-1'))).resolves.toEqual({ enabled: false, released: false });
    });
});
