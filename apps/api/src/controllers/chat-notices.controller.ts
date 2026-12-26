import {
    Body,
    Controller,
    Delete,
    Get,
    HttpCode,
    HttpStatus,
    Inject,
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
    CHAT_PLATFORMS,
    type ChatPlatform,
} from '@libs/chat-channels/chat-channels.types';
import {
    ChatNoticeSettingsService,
    type ChatOwner,
} from '@libs/chat-channels/notices/chat-notice-settings.service';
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
    ChatNoticeSettingsDto,
    ChatPlaceDto,
    SetNoticeChannelDto,
    SetNoticeEventsDto,
} from '../dtos/chat-notices.dto';
import { TenantScopeGuard } from '../guards/tenant-scope.guard';
import { Platform } from './chat-connections.controller';

// Beside the other notification settings, and not under `/chat`: Kody has
// these too, so people can ask for a change where they get the notices.
@ApiTags('Notifications')
@ApiBearerAuth('jwt')
@ApiStandardResponses()
@ApiParam({ name: 'platform', enum: CHAT_PLATFORMS })
@UseGuards(TenantScopeGuard, PolicyGuard)
@Controller('notifications/chat/:platform')
export class ChatNoticesController {
    constructor(
        private readonly settings: ChatNoticeSettingsService,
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
        summary: 'Read which notifications go to Slack or Discord, and where',
    })
    @ApiOkResponse({ type: ChatNoticeSettingsDto })
    public async view(
        @Platform() platform: ChatPlatform,
        @Query() { teamId }: ChatTeamDto,
    ) {
        return this.settings.view(platform, this.owner(teamId));
    }

    @Get('channels')
    @CheckPolicies(
        checkPermissions({
            action: Action.Read,
            resource: ResourceType.OrganizationSettings,
        }),
    )
    @ApiOperation({
        summary: 'List the Slack or Discord channels Kody can post in',
        description: 'In Slack, only those someone invited Kody to.',
    })
    @ApiOkResponse({ type: [ChatPlaceDto] })
    public async channels(
        @Platform() platform: ChatPlatform,
        @Query() { teamId }: ChatTeamDto,
    ) {
        return this.settings.channels(platform, this.owner(teamId));
    }

    @Put('channel')
    @CheckPolicies(
        checkPermissions({
            action: Action.Update,
            resource: ResourceType.OrganizationSettings,
        }),
    )
    @ApiOperation({
        summary: 'Choose the Slack or Discord channel notifications go to',
        description:
            'For all of them at once. To move only some, change where those notifications go.',
    })
    @ApiOkResponse({ type: ChatPlaceDto })
    public async setChannel(
        @Platform() platform: ChatPlatform,
        @Body() { teamId, channel }: SetNoticeChannelDto,
    ) {
        return this.settings.setChannel(platform, this.owner(teamId), channel);
    }

    @Delete('channel')
    @HttpCode(HttpStatus.NO_CONTENT)
    @CheckPolicies(
        checkPermissions({
            action: Action.Update,
            resource: ResourceType.OrganizationSettings,
        }),
    )
    @ApiOperation({
        summary: 'Stop sending any notification to Slack or Discord',
    })
    @ApiNoContentResponse()
    public async stop(
        @Platform() platform: ChatPlatform,
        @Query() { teamId }: ChatTeamDto,
    ) {
        await this.settings.stop(platform, this.owner(teamId));
    }

    @Put('destinations')
    @CheckPolicies(
        checkPermissions({
            action: Action.Update,
            resource: ResourceType.OrganizationSettings,
        }),
    )
    @ApiOperation({
        summary: 'Change where some notifications go in Slack or Discord',
        description:
            'Turns them on or off there, or moves them to another channel or to direct messages. The others stay as they are.',
    })
    @ApiOkResponse({ type: ChatNoticeSettingsDto })
    public async setEvents(
        @Platform() platform: ChatPlatform,
        @Body() { teamId, ...change }: SetNoticeEventsDto,
    ) {
        return this.settings.setEvents(platform, this.owner(teamId), change);
    }

    private owner(teamId: string): ChatOwner {
        return { organizationId: this.request.user.organization.uuid, teamId };
    }
}
