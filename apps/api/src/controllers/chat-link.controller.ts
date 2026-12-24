import {
    Body,
    Controller,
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
    ApiOkResponse,
    ApiOperation,
    ApiTags,
} from '@nestjs/swagger';

import {
    ChatLinksService,
    LinkingMember,
} from '@libs/chat-channels/chat-links.service';
import { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import { UserRequest } from '@libs/core/infrastructure/config/types/http/user-request.type';
import {
    Action,
    ResourceType,
} from '@libs/identity/domain/permissions/enums/permissions.enum';
import { PermissionsAbilityFactory } from '@libs/identity/infrastructure/adapters/services/permissions/permissionsAbility.factory';

import { ApiStandardResponses } from '../docs/api-standard-responses.decorator';
import {
    ApproveChatLinkDto,
    ChatLinkCodeResponseDto,
    ChatLinkQueryDto,
    ChatLinkResponseDto,
} from '../dtos/chat-link.dto';
import { TenantScopeGuard } from '../guards/tenant-scope.guard';

// Open to every member: it only says who they are in chat. Connecting the
// chat workspace itself takes the role checked in `member()`.
@ApiTags('Agent')
@ApiBearerAuth('jwt')
@ApiStandardResponses()
@UseGuards(TenantScopeGuard)
@Controller('chat/link')
export class ChatLinkController {
    constructor(
        private readonly links: ChatLinksService,
        private readonly abilities: PermissionsAbilityFactory,
        @Inject(REQUEST)
        private readonly request: UserRequest,
    ) {}

    @Get()
    @ApiOperation({
        summary: 'Read a request to link a chat account',
        description: 'Who asked in chat, and where, before approving it.',
    })
    @ApiOkResponse({ type: ChatLinkResponseDto })
    public async view(@Query() { token }: ChatLinkQueryDto) {
        return this.links.view(token, await this.member());
    }

    @Post()
    @HttpCode(HttpStatus.OK)
    @ApiOperation({
        summary: 'Approve a request to link a chat account',
        description:
            'Returns a code. The link is made when the person who asked sends it to Kody in chat.',
    })
    @ApiOkResponse({ type: ChatLinkCodeResponseDto })
    public async approve(@Body() { token, teamId }: ApproveChatLinkDto) {
        return {
            code: await this.links.approve(token, await this.member(), teamId),
        };
    }

    private async member(): Promise<LinkingMember> {
        const { user } = this.request;
        const ability = await this.abilities.createForUser(user as IUser);
        return {
            userId: user.uuid,
            organizationId: user.organization.uuid,
            mayConnect: ability.can(Action.Create, ResourceType.PluginSettings),
        };
    }
}
