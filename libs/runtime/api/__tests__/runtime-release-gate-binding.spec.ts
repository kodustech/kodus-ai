import 'reflect-metadata';

import { LICENSE_SERVICE_TOKEN } from '@libs/ee/license/interfaces/license.interface';
import { LicensedRuntimeRelease } from '@libs/ee/runtime/licensed-runtime-release.gate';

import { RUNTIME_RELEASE_GATE, RUNTIME_RELEASE_TRACK } from '../domain/ports';
import { ReleaseTrackRuntimeRelease } from '../infrastructure/release-track-runtime-release.gate';
import { RuntimeApiModule } from '../runtime-api.module';
import { RuntimeReleaseGateModule } from '../runtime-release-gate.module';

type FactoryProvider = { provide: unknown; useFactory: (...args: unknown[]) => unknown; inject: unknown[] };

const providersOf = (module: unknown) => (Reflect.getMetadata('providers', module as object) ?? []) as unknown[];
const isGate = (p: unknown) => !!p && typeof p === 'object' && (p as { provide?: unknown }).provide === RUNTIME_RELEASE_GATE;

function gateProvider(): FactoryProvider {
    return providersOf(RuntimeReleaseGateModule).find(isGate) as FactoryProvider;
}

describe('the Runtime release gate the API binds', () => {
    it('is the licensed gate: released to the org and licensed to it', async () => {
        const provider = gateProvider();
        expect(provider.inject).toEqual([ReleaseTrackRuntimeRelease, LICENSE_SERVICE_TOKEN]);

        const release = { isEnabledFor: jest.fn(async () => true) };
        const license = { validateOrganizationLicense: jest.fn(async () => ({ valid: true, subscriptionStatus: 'active', planType: 'free_byok' })) };
        const gate = provider.useFactory(release, license) as LicensedRuntimeRelease;

        expect(gate).toBeInstanceOf(LicensedRuntimeRelease);
        // Released (alpha) but the license does not grant it: closed.
        await expect(gate.isEnabledFor('org-1')).resolves.toBe(false);
        expect(license.validateOrganizationLicense).toHaveBeenCalledWith({ organizationId: 'org-1' });
    });

    it('builds the release-track check as its own provider, so the licensed gate can wrap it', () => {
        expect(providersOf(RuntimeReleaseGateModule)).toContain(ReleaseTrackRuntimeRelease);
        expect(Reflect.getMetadata('exports', RuntimeReleaseGateModule)).toEqual([RUNTIME_RELEASE_GATE, RUNTIME_RELEASE_TRACK]);
    });

    it('exposes the release-track check alone, so the entitlement can tell released from licensed', () => {
        const provider = providersOf(RuntimeReleaseGateModule).find(
            (p) => !!p && typeof p === 'object' && (p as { provide?: unknown }).provide === RUNTIME_RELEASE_TRACK,
        ) as { useExisting?: unknown } | undefined;
        expect(provider?.useExisting).toBe(ReleaseTrackRuntimeRelease);
    });

    it('is bound once: the Runtime API takes it from the gate module and passes it on', () => {
        expect(providersOf(RuntimeApiModule).some(isGate)).toBe(false);
        expect(Reflect.getMetadata('imports', RuntimeApiModule)).toContain(RuntimeReleaseGateModule);
        expect(Reflect.getMetadata('exports', RuntimeApiModule)).toContain(RuntimeReleaseGateModule);
    });
});
