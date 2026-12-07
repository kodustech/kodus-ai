import { Controller, Get, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import type { UserRequest } from '@libs/core/infrastructure/config/types/http/user-request.type';
import { GetRuntimeEntitlementUseCase } from '@libs/runtime/api/application/use-cases/runtime-entitlement.use-case';

import { ApiStandardResponses } from '../../docs/api-standard-responses.decorator';

/**
 * Whether the web shows Kody Runtime to the signed-in org. Not behind `RuntimeReleaseGuard`: it must answer `false`
 * to an org the Runtime is not open to, where every other Runtime route is a 404. The global JWT guard still runs.
 */
@ApiTags('Kody Runtime')
@ApiStandardResponses()
@ApiBearerAuth('jwt')
@Controller('runtime/entitlement')
export class RuntimeEntitlementController {
    constructor(private readonly getEntitlementUseCase: GetRuntimeEntitlementUseCase) {}

    @Get()
    @ApiOperation({
        summary: 'Whether Kody Runtime is open to the org',
        description: "{ enabled } for the caller's organization: released to it and licensed to it. False, never 404, when it is not.",
    })
    get(@Req() req: UserRequest) {
        return this.getEntitlementUseCase.execute({ user: req.user });
    }
}
