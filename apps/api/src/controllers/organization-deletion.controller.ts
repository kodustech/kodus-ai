import {
    Body,
    Controller,
    Get,
    HttpCode,
    HttpStatus,
    Inject,
    Post,
} from '@nestjs/common';
import { REQUEST } from '@nestjs/core';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import { UserRequest } from '@libs/core/infrastructure/config/types/http/user-request.type';
import { GetOrganizationDeletionPreviewUseCase } from '@libs/data-deletion/application/use-cases/get-organization-deletion-preview.use-case';
import { RequestOrganizationDeletionUseCase } from '@libs/data-deletion/application/use-cases/request-organization-deletion.use-case';
import { RequestOrganizationDeletionDto } from '@libs/data-deletion/dtos/request-organization-deletion.dto';

import { ApiStandardResponses } from '../docs/api-standard-responses.decorator';

/**
 * Workspace deletion. Not RBAC-gated: the organization's only active user
 * may delete it whatever their role, so the gate lives in the use cases.
 */
@ApiTags('Organization')
@ApiStandardResponses()
@Controller('organization/deletion')
export class OrganizationDeletionController {
    constructor(
        private readonly getPreview: GetOrganizationDeletionPreviewUseCase,
        private readonly requestDeletion: RequestOrganizationDeletionUseCase,
        @Inject(REQUEST)
        private readonly request: UserRequest,
    ) {}

    @Get('/preview')
    @ApiBearerAuth('jwt')
    @ApiOperation({
        summary: 'Preview the workspace deletion',
        description:
            "What deleting the caller's workspace removes, what happens on each Git connection and to billing, what is retained and for how long, and whether the caller may delete it.",
    })
    public async preview() {
        return this.getPreview.execute(this.request.user);
    }

    @Post()
    @HttpCode(HttpStatus.ACCEPTED)
    @ApiBearerAuth('jwt')
    @ApiOperation({
        summary: 'Delete the workspace',
        description:
            'Switches the workspace off and starts removing its data; cannot be undone. Status `pending` means it is switched off; `requested` means it starts once billing confirms. 403 NOT_OWNER / NO_ACTIVE_OWNER, 409 CONFIRMATION_MISMATCH / ALREADY_REQUESTED.',
    })
    public async requestOrganizationDeletion(
        @Body() body: RequestOrganizationDeletionDto,
    ) {
        return this.requestDeletion.execute(this.request.user, body);
    }
}
