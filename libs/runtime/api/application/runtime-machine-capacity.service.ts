import { Inject, Injectable, Optional } from '@nestjs/common';

import { createLogger } from '@libs/core/log/logger';

import { defaultMachineSize, servedPresetsOf } from '../domain/machine-size-plan';
import { RUNTIME_MACHINE_GRANT_READER, type RuntimeMachineGrantReader } from '../domain/ports';
import type { MachineSizePreset } from '@libs/runtime/contracts/machine-size';

export interface RuntimeMachineCapacityView {
    /** The presets a perRun pool of the installation serves the org (its VM shape); null: unknown (nothing is refused for it). */
    served: Set<MachineSizePreset> | null;
    /** The preset an environment with none chosen boots at; null: the host's own default. */
    defaultPreset: MachineSizePreset | null;
}

/**
 * The VM shapes the installation serves the org, read from the Runtime database when it is reachable. A read that fails, or a
 * deployment without API_RUNTIME_DATABASE_READ_URL, knows nothing: the plan's ceiling (API_RUNTIME_MACHINE_SIZE_MAX) is then
 * the only bound, and placement still refuses a size no pool serves (size_unavailable).
 */
@Injectable()
export class RuntimeMachineCapacity {
    private readonly logger = createLogger(RuntimeMachineCapacity.name);

    constructor(
        @Optional()
        @Inject(RUNTIME_MACHINE_GRANT_READER)
        private readonly reader?: RuntimeMachineGrantReader,
    ) {}

    async of(organizationId: string): Promise<RuntimeMachineCapacityView> {
        if (!this.reader) return { served: null, defaultPreset: null };
        try {
            const facts = await this.reader.factsFor(organizationId);
            const served = servedPresetsOf(facts.pools);
            return { served, defaultPreset: defaultMachineSize({ ownCells: facts.ownCells, served }) };
        } catch (e) {
            this.logger.warn({
                message: 'Runtime machine shapes could not be read; only the plan bounds the machine size',
                context: RuntimeMachineCapacity.name,
                error: e instanceof Error ? e : undefined,
                metadata: { organizationId },
            });
            return { served: null, defaultPreset: null };
        }
    }
}
