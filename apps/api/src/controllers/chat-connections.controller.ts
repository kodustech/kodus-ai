import {
    Body,
    Controller,
    Delete,
    Get,
    HttpCode,
    HttpStatus,
    Inject,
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
    ApiTags,
} from '@nestjs/swagger';

import {
    ChatConnectionsService,
    ConnectingMember,
} from '@libs/chat-channels/chat-connections.service';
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
    ChatTeamDto,
    DiscordConnectionResponseDto,
    FinishDiscordDto,
    FinishDiscordResponseDto,
    StartDiscordAccountDto,
    StartDiscordResponseDto,
} from '../dtos/chat-connections.dto';
import { TenantScopeGuard } from '../guards/tenant-scope.guard';

// Connecting a server takes the role that connects plugins. Every member
// connects their own account.
@ApiTags('Chat')
@ApiBearerAuth('jwt')
@ApiStandardResponses()
@UseGuards(TenantScopeGuard, PolicyGuard)
@Controller('chat/discord')
export class ChatConnectionsController {
    constructor(
        private readonly connections: ChatConnectionsService,
        private readonly abilities: PermissionsAbilityFactory,
        @Inject(REQUEST)
        private readonly request: UserRequest,
    ) {}

    @Get()
    @ApiOperation({ summary: 'Read how Discord is connected' })
    @ApiOkResponse({ type: DiscordConnectionResponseDto })
    public async view(@Query() { teamId }: ChatTeamDto) {
        return this.connections.view(await this.member(), teamId);
    }

    @Post('server')
    @HttpCode(HttpStatus.OK)
    @CheckPolicies(
        checkPermissions({
            action: Action.Create,
            resource: ResourceType.PluginSettings,
        }),
    )
    @ApiOperation({
        summary: 'Start connecting a Discord server',
        description: 'Returns the page of Discord where the server is chosen.',
    })
    @ApiOkResponse({ type: StartDiscordResponseDto })
    public async startServer(@Body() { teamId }: ChatTeamDto) {
        return {
            url: await this.connections.start(
                await this.member(),
                teamId,
                'workspace',
            ),
        };
    }

    @Delete('server')
    @HttpCode(HttpStatus.NO_CONTENT)
    @CheckPolicies(
        checkPermissions({
            action: Action.Delete,
            resource: ResourceType.PluginSettings,
        }),
    )
    @ApiOperation({ summary: 'Disconnect the Discord server' })
    @ApiNoContentResponse()
    public async disconnectServer(@Query() { teamId }: ChatTeamDto) {
        await this.connections.disconnectServer(await this.member(), teamId);
    }

    @Post('account')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Start connecting your own Discord account',
        description: 'Returns the page of Discord where you confirm it.',
    })
    @ApiOkResponse({ type: StartDiscordResponseDto })
    public async startAccount(
        @Body() { teamId, serverId }: StartDiscordAccountDto,
    ) {
        return {
            url: await this.connections.start(
                await this.member(),
                teamId,
                'account',
                serverId,
            ),
        };
    }

    @Delete('account')
    @HttpCode(HttpStatus.NO_CONTENT)
    @ApiOperation({ summary: 'Disconnect your own Discord account' })
    @ApiNoContentResponse()
    public async disconnectAccount() {
        await this.connections.disconnectAccount(await this.member());
    }

    @Post('finish')
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Finish connecting, back from Discord',
        description: 'Only for the person who started it, once.',
    })
    @ApiOkResponse({ type: FinishDiscordResponseDto })
    public async finish(@Body() { state, code }: FinishDiscordDto) {
        return this.connections.finish(await this.member(), state, code);
    }

    private async member(): Promise<ConnectingMember> {
        const { user } = this.request;
        const ability = await this.abilities.createForUser(user as IUser);
        return {
            userId: user.uuid,
            organizationId: user.organization.uuid,
            mayConnectWorkspace: ability.can(
                Action.Create,
                ResourceType.PluginSettings,
            ),
        };
    }
}
