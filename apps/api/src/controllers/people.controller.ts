import {
    Body,
    Controller,
    Delete,
    Get,
    HttpCode,
    HttpStatus,
    Inject,
    Param,
    ParseEnumPipe,
    ParseUUIDPipe,
    Put,
    Query,
    UseGuards,
} from '@nestjs/common';
import { REQUEST } from '@nestjs/core';
import {
    ApiBearerAuth,
    ApiNoContentResponse,
    ApiOkResponse,
    ApiOperation,
    ApiParam,
    ApiTags,
} from '@nestjs/swagger';

import {
    PeopleService,
    type PeopleOwner,
} from '@libs/chat-channels/people/people.service';
import type { AccountSource } from '@libs/chat-channels/persistence/chat-channels.models';
import { UserRequest } from '@libs/core/infrastructure/config/types/http/user-request.type';
import {
    Action,
    ResourceType,
} from '@libs/identity/domain/permissions/enums/permissions.enum';
import {
    CheckPolicies,
    PolicyGuard,
} from '@libs/identity/infrastructure/adapters/services/permissions/policy.guard';
import { checkPermissions } from '@libs/identity/infrastructure/adapters/services/permissions/policy.handlers';

import { ApiStandardResponses } from '../docs/api-standard-responses.decorator';
import { ChatTeamDto } from '../dtos/chat-connections.dto';
import {
    ACCOUNT_SOURCES,
    AccountDto,
    ChooseAccountDto,
    PeopleDto,
    SearchAccountsDto,
} from '../dtos/people.dto';
import { TenantScopeGuard } from '../guards/tenant-scope.guard';

const Source = () =>
    Param(
        'source',
        new ParseEnumPipe(
            Object.fromEntries(ACCOUNT_SOURCES.map((name) => [name, name])),
        ),
    );

@ApiTags('Notifications')
@ApiBearerAuth('jwt')
@ApiStandardResponses()
@UseGuards(TenantScopeGuard, PolicyGuard)
@Controller('notifications/people')
export class PeopleController {
    constructor(
        private readonly people: PeopleService,
        @Inject(REQUEST)
        private readonly request: UserRequest,
    ) {}

    @Get()
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.OrganizationSettings,
        }),
    )
    @ApiOperation({
        summary: 'Read who each member is in Git, Slack and Discord',
    })
    @ApiOkResponse({ type: PeopleDto })
    public async view(@Query() { teamId }: ChatTeamDto) {
        return this.people.view(this.owner(teamId));
    }

    @Get('accounts')
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.OrganizationSettings,
        }),
    )
    @ApiOperation({
        summary: 'Find accounts in Git, Slack or Discord by name',
    })
    @ApiOkResponse({ type: [AccountDto] })
    public async accounts(
        @Query() { teamId, source, name }: SearchAccountsDto,
    ) {
        return this.people.search(this.owner(teamId), source, name);
    }

    @Put(':userId/accounts/:source')
    @HttpCode(HttpStatus.NO_CONTENT)
    @CheckPolicies(
        checkPermissions({
            action: Action.Update,
            resource: ResourceType.OrganizationSettings,
        }),
    )
    @ApiOperation({
        summary: 'Say who a member is in Git, Slack or Discord',
        description:
            'So notifications reach them. It does not let that account act as the member.',
    })
    @ApiParam({ name: 'source', enum: ACCOUNT_SOURCES })
    @ApiNoContentResponse()
    public async choose(
        @Param('userId', ParseUUIDPipe) userId: string,
        @Source() source: AccountSource,
        @Body() { teamId, accountId }: ChooseAccountDto,
    ) {
        await this.people.choose(this.owner(teamId), userId, source, accountId);
    }

    @Delete(':userId/accounts/:source')
    @HttpCode(HttpStatus.NO_CONTENT)
    @CheckPolicies(
        checkPermissions({
            action: Action.Update,
            resource: ResourceType.OrganizationSettings,
        }),
    )
    @ApiOperation({
        summary: 'Undo who a member was said to be in Git, Slack or Discord',
    })
    @ApiParam({ name: 'source', enum: ACCOUNT_SOURCES })
    @ApiNoContentResponse()
    public async forget(
        @Param('userId', ParseUUIDPipe) userId: string,
        @Source() source: AccountSource,
        @Query() { teamId }: ChatTeamDto,
    ) {
        await this.people.forget(this.owner(teamId), userId, source);
    }

    private owner(teamId: string): PeopleOwner {
        const { uuid: userId, organization } = this.request.user;
        return { organizationId: organization.uuid, teamId, userId };
    }
}
