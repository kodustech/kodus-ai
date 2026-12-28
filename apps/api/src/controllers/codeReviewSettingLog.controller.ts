import {
    Body,
    Controller,
    Get,
    HttpCode,
    HttpStatus,
    Post,
    Query,
    UseGuards,
} from '@nestjs/common';
import { EnterpriseTierGuard } from '@libs/ee/license/guards/enterprise-tier.guard';
import {
    Action,
    ResourceType,
} from '@libs/identity/domain/permissions/enums/permissions.enum';
import {
    AppliesConnectionScope,
    CheckPolicies,
    PolicyGuard,
} from '@libs/identity/infrastructure/adapters/services/permissions/policy.guard';
import { checkPermissions } from '@libs/identity/infrastructure/adapters/services/permissions/policy.handlers';
import { FindCodeReviewSettingsLogsUseCase } from '@libs/ee/codeReviewSettingsLog/application/use-cases/find-code-review-settings-logs.use-case';
import { RegisterUserStatusLogUseCase } from '@libs/ee/codeReviewSettingsLog/application/use-cases/register-use-status-log.use-case';
import { CodeReviewSettingsLogFiltersDto } from '@libs/ee/codeReviewSettingsLog/dtos/code-review-settings-log-filters.dto';
import { UserStatusDto } from '@libs/ee/codeReviewSettingsLog/dtos/user-status-change.dto';
import {
    ApiBearerAuth,
    ApiNoContentResponse,
    ApiOperation,
    ApiOkResponse,
    ApiTags,
} from '@nestjs/swagger';
import { Public } from '@libs/identity/infrastructure/adapters/services/auth/public.decorator';
import { ApiStandardResponses } from '../docs/api-standard-responses.decorator';
import { CodeReviewSettingsLogResponseDto } from '../dtos/code-review-settings-log-response.dto';
import { BillingSignatureGuard } from '../guards/billing-signature.guard';

/**
 * Called by kodus-service-billing when a license seat changes. main.ts keeps
 * the raw body of this route for the signature; a spec ties this path to the
 * route's decorators, which stay literal for the RBAC manifest.
 */
export const USER_STATUS_CHANGE_PATH = '/user-log/status-change';

@ApiTags('Code Review Logs')
@ApiStandardResponses()
@UseGuards(EnterpriseTierGuard)
@Controller('user-log')
export class CodeReviewSettingLogController {
    constructor(
        private readonly findCodeReviewSettingsLogsUseCase: FindCodeReviewSettingsLogsUseCase,
        private readonly registerUserStatusLogUseCase: RegisterUserStatusLogUseCase,
    ) {}

    // No user JWT: kodus-service-billing calls it, signed with the shared
    // billing secret like the /billing/events callbacks. Billing now sends
    // seat changes to /billing/events/user-status-changed and falls back here
    // only when that route is not deployed; drop this one once both are out.
    @Post('/status-change')
    @Public()
    @UseGuards(BillingSignatureGuard)
    @ApiOperation({
        summary: 'Register user status change',
        description: 'Registers a user status change log entry.',
    })
    @ApiNoContentResponse({ description: 'Status change registered' })
    public async registerStatusChange(
        @Body() body: UserStatusDto,
    ): Promise<void> {
        return await this.registerUserStatusLogUseCase.execute(body);
    }

    @Get('/code-review-settings')
    @ApiBearerAuth('jwt')
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.Logs,
        }),
    )
    @ApiOperation({
        summary: 'List code review settings logs',
        description: 'Return audit logs for code review settings changes.',
    })
    @ApiOkResponse({ type: CodeReviewSettingsLogResponseDto })
    public async findCodeReviewSettingsLogs(
        @Query() filters: CodeReviewSettingsLogFiltersDto,
    ) {
        return await this.findCodeReviewSettingsLogsUseCase.execute(filters);
    }

    // The same read as the GET, with the filters in the body: the cloud WAF
    // refuses a query string with text such as `docs/*` or `../src`.
    @Post('/code-review-settings/search')
    @HttpCode(HttpStatus.OK)
    @ApiBearerAuth('jwt')
    @UseGuards(PolicyGuard)
    @AppliesConnectionScope()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.Logs,
        }),
    )
    @ApiOperation({
        summary: 'Search code review settings logs',
        description:
            'Return audit logs for code review settings changes, with the filters in the request body.',
    })
    @ApiOkResponse({ type: CodeReviewSettingsLogResponseDto })
    public async searchCodeReviewSettingsLogs(
        @Body() filters: CodeReviewSettingsLogFiltersDto,
    ) {
        return await this.findCodeReviewSettingsLogsUseCase.execute(filters);
    }
}
