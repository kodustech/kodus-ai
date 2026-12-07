import 'reflect-metadata';

import { LICENSE_SERVICE_TOKEN } from '@libs/ee/license/interfaces/license.interface';
import { LicensedRuntimeRelease } from '@libs/ee/runtime/licensed-runtime-release.gate';

import { RUNTIME_RELEASE_GATE } from '../domain/ports';
import { ReleaseTrackRuntimeRelease } from '../infrastructure/release-track-runtime-release.gate';
import { RuntimeApiModule } from '../runtime-api.module';

type FactoryProvider = { provide: unknown; useFactory: (...args: unknown[]) => unknown; inject: unknown[] };

function gateProvider(): FactoryProvider {
    const providers = (Reflect.getMetadata('providers', RuntimeApiModule) ?? []) as unknown[];
    const found = providers.find((p) => !!p && typeof p === 'object' && (p as { provide?: unknown }).provide === RUNTIME_RELEASE_GATE);
    return found as FactoryProvider;
}

describe('the Runtime release gate the API binds', () => {
    it('is the licensed gate: released to the org and licensed to it', async () => {
        const provider = gateProvider();
        expect(provider.inject).toEqual([ReleaseTrackRuntimeRelease, LICENSE_SERVICE_TOKEN]);

        const release = { isEnabledFor: jest.fn(async () => true) };
        const license = { validateOrganizationLicense: jest.fn(async () => ({ valid: true, entitlements: [] })) };
        const gate = provider.useFactory(release, license) as LicensedRuntimeRelease;

        expect(gate).toBeInstanceOf(LicensedRuntimeRelease);
        // Released (alpha) but the license does not grant it: closed.
        await expect(gate.isEnabledFor('org-1')).resolves.toBe(false);
        expect(license.validateOrganizationLicense).toHaveBeenCalledWith({ organizationId: 'org-1' });
    });

    it('builds the release-track check as its own provider, so the licensed gate can wrap it', () => {
        const providers = (Reflect.getMetadata('providers', RuntimeApiModule) ?? []) as unknown[];
        expect(providers).toContain(ReleaseTrackRuntimeRelease);
    });
});
