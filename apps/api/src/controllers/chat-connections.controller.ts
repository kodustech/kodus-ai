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
    Post,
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
    ChatConnectionsService,
    ConnectingMember,
} from '@libs/chat-channels/chat-connections.service';
import {
    CHAT_PLATFORMS,
    type ChatPlatform,
} from '@libs/chat-channels/chat-channels.types';
import { UserRequest } from '@libs/core/infrastructure/config/types/http/user-request.type';
import {
    Action,
    ResourceType,
} from '@libs/identity/domain/permissions/enums/permissions.enum';
import { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import { PermissionsAbilityFactory } from '@libs/identity/infrastructure/adapters/services/permissions/permissionsAbility.factory';
import {
    CheckPolicies,
    PolicyGuard,
} from '@libs/identity/infrastructure/adapters/services/permissions/policy.guard';
import { checkPermissions } from '@libs/identity/infrastructure/adapters/services/permissions/policy.handlers';

import { ApiStandardResponses } from '../docs/api-standard-responses.decorator';
import {
    ChatConnectionResponseDto,
    ChatTeamDto,
    FinishChatDto,
    FinishChatResponseDto,
    StartChatAccountDto,
    StartChatResponseDto,
} from '../dtos/chat-connections.dto';
import { TenantScopeGuard } from '../guards/tenant-scope.guard';

export const Platform = () =>
    Param(
        'platform',
        new ParseEnumPipe(
            Object.fromEntries(CHAT_PLATFORMS.map((name) => [name, name])),
        ),
    );

// Connecting a chat workspace takes the role that connects plugins. Every
// member connects their own account.
@ApiTags('Chat')
@ApiBearerAuth('jwt')
@ApiStandardResponses()
@ApiParam({ name: 'platform', enum: CHAT_PLATFORMS })
@UseGuards(TenantScopeGuard, PolicyGuard)
@Controller('chat/:platform')
export class ChatConnectionsController {
    constructor(
        private readonly connections: ChatConnectionsService,
        private readonly abilities: PermissionsAbilityFactory,
        @Inject(REQUEST)
        private readonly request: UserRequest,
    ) {}

    @Get()
    @ApiOperation({ summary: 'Read how Slack or Discord is connected' })
    @ApiOkResponse({ type: ChatConnectionResponseDto })
    public async view(
        @Platform() platform: ChatPlatform,
        @Query() { teamId }: ChatTeamDto,
    ) {
        return this.connections.view(platform, await this.member(), teamId);
    }

    @Post('workspace')
    @HttpCode(HttpStatus.OK)
    @CheckPolicies(
        checkPermissions({
            action: Action.Create,
            resource: ResourceType.PluginSettings,
        }),
    )
    @ApiOperation({
        summary: 'Start connecting a Slack workspace or a Discord server',
        description:
            'Returns the page where it is chosen, or no page when it is connected already: an install set up for a single Slack workspace.',
    })
    @ApiOkResponse({ type: StartChatResponseDto })
    public async startWorkspace(
        @Platform() platform: ChatPlatform,
        @Body() { teamId }: ChatTeamDto,
    ) {
        return {
            url: await this.connections.start(
                platform,
                await this.member(),
                teamId,
                'workspace',
            ),
        };
    }

    @Delete('workspace')
    @HttpCode(HttpStatus.NO_CONTENT)
    @CheckPolicies(
        checkPermissions({
            action: Action.Delete,
            resource: ResourceType.PluginSettings,
        }),
    )
    @ApiOperation({
        summary: 'Disconnect the Slack workspace or Discord server',
    })
    @ApiNoContentResponse()
    public async disconnectWorkspace(
        @Platform() platform: ChatPlatform,
        @Query() { teamId }: ChatTeamDto,
    ) {
        await this.connections.disconnectWorkspace(
            platform,
            await this.member(),
            teamId,
        );
    }

    @Post('account')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Start connecting your own chat account',
        description: 'Returns the page where you confirm it.',
    })
    @ApiOkResponse({ type: StartChatResponseDto })
    public async startAccount(
        @Platform() platform: ChatPlatform,
        @Body() { teamId, workspaceId }: StartChatAccountDto,
    ) {
        return {
            url: await this.connections.start(
                platform,
                await this.member(),
                teamId,
                'account',
                workspaceId,
            ),
        };
    }

    @Delete('account')
    @HttpCode(HttpStatus.NO_CONTENT)
    @ApiOperation({ summary: 'Disconnect your own chat account' })
    @ApiNoContentResponse()
    public async disconnectAccount(@Platform() platform: ChatPlatform) {
        await this.connections.disconnectAccount(platform, await this.member());
    }

    @Post('finish')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Finish connecting, back from Slack or Discord',
        description: 'Only for the person who started it, once.',
    })
    @ApiOkResponse({ type: FinishChatResponseDto })
    public async finish(
        @Platform() platform: ChatPlatform,
        @Body() { state, code }: FinishChatDto,
    ) {
        return this.connections.finish(
            platform,
            await this.member(),
            state,
            code,
        );
    }

    private async member(): Promise<ConnectingMember> {
        const { user } = this.request;
        const ability = await this.abilities.createForUser(user as IUser);
        return {
            userId: user.uuid,
            email: user.email,
            organizationId: user.organization.uuid,
            mayConnectWorkspace: ability.can(
                Action.Create,
                ResourceType.PluginSettings,
            ),
        };
    }
}
