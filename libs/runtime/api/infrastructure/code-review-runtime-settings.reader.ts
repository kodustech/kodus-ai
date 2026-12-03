import { Inject, Injectable } from '@nestjs/common';

import { ParametersKey } from '@libs/core/domain/enums/parameters-key.enum';
import {
    PARAMETERS_SERVICE_TOKEN,
    type IParametersService,
} from '@libs/organization/domain/parameters/contracts/parameters.service.contract';

import type { RuntimeReviewSettingsReader } from '../domain/ports';

@Injectable()
export class CodeReviewRuntimeSettingsReader implements RuntimeReviewSettingsReader {
    constructor(
        @Inject(PARAMETERS_SERVICE_TOKEN)
        private readonly parameters: Pick<IParametersService, 'findByKey'>,
    ) {}

    async load(organizationId: string, teamIds: readonly string[]) {
        const configs = new Map(
            await Promise.all(
                [...new Set(teamIds)].map(async (teamId) => {
                    const row = await this.parameters.findByKey(
                        ParametersKey.CODE_REVIEW_CONFIG,
                        { organizationId, teamId },
                    );
                    return [teamId, row?.configValue] as const;
                }),
            ),
        );
        return (teamId: string, repositoryId: string): boolean | undefined => {
            const config = configs.get(teamId);
            const repository = config?.repositories?.find(
                (entry) => entry.id === repositoryId,
            );
            const value =
                repository?.configs?.runtimeEnabled ??
                config?.configs?.runtimeEnabled;
            return value === undefined ? undefined : value === true;
        };
    }
}
