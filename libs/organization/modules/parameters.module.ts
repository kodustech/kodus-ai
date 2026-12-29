import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { CentralizedConfigModule } from '@libs/centralized-config/modules/centralized-config.module';

import { CreateOrUpdateParametersUseCase } from '../application/use-cases/parameters/create-or-update-use-case';
import { FindByKeyParametersUseCase } from '../application/use-cases/parameters/find-by-key-use-case';
import { GetDefaultConfigUseCase } from '../application/use-cases/parameters/get-default-config.use-case';
import { PARAMETERS_REPOSITORY_TOKEN } from '../domain/parameters/contracts/parameters.repository.contracts';
import { PARAMETERS_SERVICE_TOKEN } from '../domain/parameters/contracts/parameters.service.contract';
import { ParametersRepository } from '../infrastructure/adapters/repositories/parameters.repository';
import { ParametersModel } from '../infrastructure/adapters/repositories/schemas/parameters.model';
import { ParametersService } from '../infrastructure/adapters/services/parameters.service';

// UpdateOrCreateCodeReviewParameterUseCase belongs to
// CodeReviewConfigurationModule alone. A second registration here was
// injected without CodeManagementService and refused valid approval
// policies (#3098).
@Module({
    imports: [
        TypeOrmModule.forFeature([ParametersModel]),
        // CentralizedConfigPrService, for FindByKeyParametersUseCase.
        forwardRef(() => CentralizedConfigModule),
    ],
    providers: [
        CreateOrUpdateParametersUseCase,
        FindByKeyParametersUseCase,
        GetDefaultConfigUseCase,
        {
            provide: PARAMETERS_REPOSITORY_TOKEN,
            useClass: ParametersRepository,
        },
        {
            provide: PARAMETERS_SERVICE_TOKEN,
            useClass: ParametersService,
        },
    ],
    exports: [
        PARAMETERS_REPOSITORY_TOKEN,
        PARAMETERS_SERVICE_TOKEN,
        CreateOrUpdateParametersUseCase,
        FindByKeyParametersUseCase,
        GetDefaultConfigUseCase,
    ],
})
export class ParametersModule {}
