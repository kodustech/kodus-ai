import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { OrganizationParametersService } from '../infrastructure/adapters/services/organizationParameters.service';
import { OrganizationParametersModel } from '../infrastructure/adapters/repositories/schemas/organizationParameters.model';
import { ORGANIZATION_PARAMETERS_SERVICE_TOKEN } from '../domain/organizationParameters/contracts/organizationParameters.service.contract';
import { ORGANIZATION_PARAMETERS_REPOSITORY_TOKEN } from '../domain/organizationParameters/contracts/organizationParameters.repository.contract';
import { OrganizationParametersRepository } from '../infrastructure/adapters/repositories/organizationParameters.repository';
import { CreateOrUpdateOrganizationParametersUseCase } from '../application/use-cases/organizationParameters/create-or-update.use-case';
import { FindByKeyOrganizationParametersUseCase } from '../application/use-cases/organizationParameters/find-by-key.use-case';
import { DeleteByokConfigUseCase } from '../application/use-cases/organizationParameters/delete-byok-config.use-case';
import { GetLLMConfigStatusUseCase } from '../application/use-cases/organizationParameters/get-llm-config-status.use-case';
import { GetByokProvidersUseCase } from '../application/use-cases/organizationParameters/get-byok-providers.use-case';
import { IgnoreBotsUseCase } from '../application/use-cases/organizationParameters/ignore-bots.use-case';
import { UpdateAuthorFiltersUseCase } from '../application/use-cases/organizationParameters/update-author-filters.use-case';
import { ConnectionAccessModule } from '@libs/identity/modules/connection-access.module';
import {
    GET_COCKPIT_METRICS_VISIBILITY_USE_CASE_TOKEN,
    GetCockpitMetricsVisibilityUseCase,
    GetModelsByProviderUseCase,
    GetModelCapabilitiesUseCase,
    TestByokConnectionUseCase,
    TestByokModelUseCase,
    ListModelOverridesUseCase,
    ClearModelOverridesUseCase,
} from '../application/use-cases/organizationParameters';
import { ChatGptPlanAuthService } from '../infrastructure/adapters/services/chatgpt-plan-auth.service';
import { ChatGptPlanConnectionUseCase } from '../application/use-cases/organizationParameters/chatgpt-plan-connection.use-case';
import {
    CHATGPT_PLAN_SIGN_IN_STORE,
    TypeOrmChatGptPlanSignInStore,
} from '../infrastructure/adapters/services/chatgpt-plan-sign-in.store';
import {
    CHATGPT_PLAN_AUTH_STORE,
    TypeOrmChatGptPlanAuthStore,
} from '../infrastructure/adapters/services/chatgpt-plan-auth.store';
import { PlatformModule } from '@libs/platform/modules/platform.module';
import { CodebaseModule } from '@libs/code-review/modules/codebase.module';
import { ProviderModule } from '@libs/core/infrastructure/services/providers/provider.module';
import { ParametersModule } from './parameters.module';
import { TeamModule } from './team.module';
import { OrganizationModule } from './organization.module';
import { UltraReviewGate } from '@libs/ee/ultra-review/ultra-review-gate';
import {
    KODUS_PROVIDER_GATE_TOKEN,
    KodusProviderGate,
} from '@libs/core/infrastructure/services/providers/kodus-provider-gate.service';

@Module({
    imports: [
        TypeOrmModule.forFeature([OrganizationParametersModel]),
        forwardRef(() => PlatformModule),
        forwardRef(() => CodebaseModule),
        forwardRef(() => ParametersModule),
        // The BYOK model-delete guard reads every team's code-review config.
        forwardRef(() => TeamModule),
        // The Kodus provider gate reads the org's release track.
        forwardRef(() => OrganizationModule),
        ProviderModule,
        ConnectionAccessModule,
    ],
    providers: [
        {
            provide: GET_COCKPIT_METRICS_VISIBILITY_USE_CASE_TOKEN,
            useClass: GetCockpitMetricsVisibilityUseCase,
        },
        {
            provide: ORGANIZATION_PARAMETERS_SERVICE_TOKEN,
            useClass: OrganizationParametersService,
        },
        {
            provide: ORGANIZATION_PARAMETERS_REPOSITORY_TOKEN,
            useClass: OrganizationParametersRepository,
        },
        {
            provide: CHATGPT_PLAN_AUTH_STORE,
            useClass: TypeOrmChatGptPlanAuthStore,
        },
        {
            provide: CHATGPT_PLAN_SIGN_IN_STORE,
            useClass: TypeOrmChatGptPlanSignInStore,
        },
        ChatGptPlanAuthService,
        ChatGptPlanConnectionUseCase,
        CreateOrUpdateOrganizationParametersUseCase,
        FindByKeyOrganizationParametersUseCase,
        DeleteByokConfigUseCase,
        GetLLMConfigStatusUseCase,
        GetByokProvidersUseCase,
        { provide: KODUS_PROVIDER_GATE_TOKEN, useClass: KodusProviderGate },
        UltraReviewGate,
        IgnoreBotsUseCase,
        UpdateAuthorFiltersUseCase,
        GetModelsByProviderUseCase,
        GetModelCapabilitiesUseCase,
        TestByokConnectionUseCase,
        TestByokModelUseCase,
        ListModelOverridesUseCase,
        ClearModelOverridesUseCase,
    ],
    exports: [
        ChatGptPlanAuthService,
        ChatGptPlanConnectionUseCase,
        ORGANIZATION_PARAMETERS_SERVICE_TOKEN,
        ORGANIZATION_PARAMETERS_REPOSITORY_TOKEN,
        CreateOrUpdateOrganizationParametersUseCase,
        FindByKeyOrganizationParametersUseCase,
        DeleteByokConfigUseCase,
        GetLLMConfigStatusUseCase,
        GetByokProvidersUseCase,
        IgnoreBotsUseCase,
        UpdateAuthorFiltersUseCase,
        GET_COCKPIT_METRICS_VISIBILITY_USE_CASE_TOKEN,
        GetModelsByProviderUseCase,
        GetModelCapabilitiesUseCase,
        TestByokConnectionUseCase,
        TestByokModelUseCase,
        ListModelOverridesUseCase,
        ClearModelOverridesUseCase,
        ProviderModule, // Added
    ],
})
export class OrganizationParametersModule {}
