import { forwardRef, Module } from '@nestjs/common';

import { LICENSE_SERVICE_TOKEN, type ILicenseService } from '@libs/ee/license/interfaces/license.interface';
import { LicenseModule } from '@libs/ee/license/license.module';
import { LicensedRuntimeEntitlement } from '@libs/ee/runtime/licensed-runtime-entitlement';
import { LicensedRuntimeRelease } from '@libs/ee/runtime/licensed-runtime-release.gate';
import { OrganizationModule } from '@libs/organization/modules/organization.module';

import { RUNTIME_RELEASE_GATE, RUNTIME_RELEASE_TRACK } from './domain/ports';
import { ReleaseTrackRuntimeRelease } from './infrastructure/release-track-runtime-release.gate';

/**
 * The one binding of RUNTIME_RELEASE_GATE (docs/runtime/licensing.md). Kody Runtime is a paid add-on in alpha: every
 * entry point asks the licensed gate (libs/ee/runtime), which opens it to an org on the alpha track whose license
 * grants `kody-runtime`. Its own module so the sandbox (SandboxModule, SANDBOX_PROVIDER=runtime) asks the same gate,
 * with the same per-org cache, without importing the Runtime API, whose graph leads back to the sandbox.
 * RUNTIME_RELEASE_TRACK is the release check alone, for the entitlement's `released` (the web's locked preview).
 */
@Module({
    imports: [forwardRef(() => LicenseModule), forwardRef(() => OrganizationModule)],
    providers: [
        ReleaseTrackRuntimeRelease,
        {
            provide: RUNTIME_RELEASE_GATE,
            inject: [ReleaseTrackRuntimeRelease, LICENSE_SERVICE_TOKEN],
            useFactory: (release: ReleaseTrackRuntimeRelease, license: ILicenseService) =>
                new LicensedRuntimeRelease(release, new LicensedRuntimeEntitlement(license)),
        },
        { provide: RUNTIME_RELEASE_TRACK, useExisting: ReleaseTrackRuntimeRelease },
    ],
    exports: [RUNTIME_RELEASE_GATE, RUNTIME_RELEASE_TRACK],
})
export class RuntimeReleaseGateModule {}
