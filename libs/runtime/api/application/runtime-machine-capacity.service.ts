import { Inject, Injectable, Optional } from '@nestjs/common';

import { createLogger } from '@libs/core/log/logger';

import { defaultMachineSize, machineGrantOf, type MachineGrant } from '../domain/machine-size-plan';
import { RUNTIME_MACHINE_GRANT_READER, type RuntimeMachineGrantReader } from '../domain/ports';
import type { MachineSizePreset } from '@libs/runtime/contracts/machine-size';

export interface RuntimeMachineCapacityView {
    /** The most one machine gets on the org's hosts; null: unknown (nothing is refused for the hosts). */
    grant: MachineGrant | null;
    /** The preset an environment with none chosen boots at; null: the host's own default. */
    defaultPreset: MachineSizePreset | null;
}

/**
 * What the org's hosts can give one machine, read from the Runtime database when it is reachable. A read that fails, or
 * a deployment without API_RUNTIME_DATABASE_READ_URL, knows nothing: the plan's ceiling (API_RUNTIME_MACHINE_SIZE_MAX)
 * is then the only bound, and the cell still refuses what it cannot grant (resources/size_unavailable).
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
        if (!this.reader) return { grant: null, defaultPreset: null };
        try {
            const facts = await this.reader.factsFor(organizationId);
            const grant = machineGrantOf(facts);
            return { grant, defaultPreset: defaultMachineSize({ ownCells: facts.ownCells, grant }) };
        } catch (e) {
            this.logger.warn({
                message: 'Runtime machine capacity could not be read; only the plan bounds the machine size',
                context: RuntimeMachineCapacity.name,
                error: e instanceof Error ? e : undefined,
                metadata: { organizationId },
            });
            return { grant: null, defaultPreset: null };
        }
    }
}
