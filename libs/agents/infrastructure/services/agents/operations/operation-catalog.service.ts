import { Injectable, ServiceUnavailableException } from '@nestjs/common';

import type { Operation } from './operation-catalog';

/**
 * Holds the catalog of the running API. Only the API process has one: it hands
 * over how to build it at boot, and the first conversation builds it.
 */
@Injectable()
export class OperationCatalogService {
    private build?: () => Operation[];
    private operations?: Operation[];

    provide(build: () => Operation[]): void {
        this.build = build;
        this.operations = undefined;
    }

    list(): readonly Operation[] {
        if (!this.operations) {
            if (!this.build) {
                throw new ServiceUnavailableException(
                    'The operation catalog is only available in the API',
                );
            }
            this.operations = this.build();
        }
        return this.operations;
    }
}
