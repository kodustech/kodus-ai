import { ConfigService } from '@nestjs/config';

import { E2BSandboxService } from '@libs/sandbox/infrastructure/providers/e2b-sandbox.service';
import { LocalSandboxService } from '@libs/sandbox/infrastructure/providers/local-sandbox.service';
import { NullSandboxProvider } from '@libs/sandbox/infrastructure/providers/null-sandbox.service';
import {
    RuntimeRoutedSandboxProvider,
    type RuntimeSandboxAdmission,
} from '@libs/sandbox/infrastructure/providers/runtime-routed-sandbox.provider';
import { RuntimeSandboxService } from '@libs/sandbox/infrastructure/providers/runtime-sandbox.service';
import type { ISandboxEgressPolicy } from '@libs/sandbox/infrastructure/services/sandbox-egress-policy.service';

// Kept out of sandbox.module.ts: that file imports modules (organization parameters, license) whose
// graph leads back to the sandbox module, so a test importing the choice alone hit the cycle.

/** Nobody is admitted: the Runtime's sandbox without a gate serves no organization. */
const NO_RUNTIME: RuntimeSandboxAdmission = { isEnabledFor: async () => false };

/**
 * SANDBOX_PROVIDER picks the sandbox (docs/runtime/sandbox.md):
 *   - null, local, e2b: that provider, for every organization;
 *   - runtime: the Kody Runtime's sandbox for the organizations the Runtime is
 *     released AND licensed to (`runtimeAdmission`, the Runtime's release
 *     gate), the non-Runtime provider (what auto picks) for every other one.
 *     Without a gate nobody gets the Runtime;
 *   - auto (the default): e2b when API_E2B_KEY is set (Kodus Cloud today),
 *     else local (commands in the worker's own container, no isolation).
 * auto never picks runtime, even with the Runtime configured: a deployment
 * opts in to the Runtime's sandbox by name.
 */
export function selectSandboxProvider(
    configService: ConfigService,
    egressPolicy?: ISandboxEgressPolicy,
    runtimeAdmission?: RuntimeSandboxAdmission,
) {
    const provider = configService.get<string>('SANDBOX_PROVIDER') || 'auto';
    if (provider === 'null') return new NullSandboxProvider();
    if (provider === 'local') return new LocalSandboxService(configService);
    if (provider === 'e2b') return new E2BSandboxService(configService, egressPolicy);
    if (provider === 'runtime' || provider === 'runtime-sandbox') {
        return new RuntimeRoutedSandboxProvider(
            new RuntimeSandboxService(configService),
            nonRuntimeProvider(configService, egressPolicy),
            runtimeAdmission ?? NO_RUNTIME,
        );
    }
    return nonRuntimeProvider(configService, egressPolicy);
}

function nonRuntimeProvider(
    configService: ConfigService,
    egressPolicy?: ISandboxEgressPolicy,
) {
    if (configService.get<string>('API_E2B_KEY')) return new E2BSandboxService(configService, egressPolicy);
    return new LocalSandboxService(configService);
}
