import { createThreadId } from '@libs/common/utils/thread-id';
import { ConversationAgentUseCase } from '@libs/agents/application/use-cases/conversation-agent.use-case';
import { OrganizationAndTeamDataDto } from '@libs/core/domain/dtos/organizationAndTeamData.dto';
import { UserRequest } from '@libs/core/infrastructure/config/types/http/user-request.type';
import { Body, Controller, Inject, Post, UseGuards } from '@nestjs/common';
import { REQUEST } from '@nestjs/core';
import {
    ApiTags,
    ApiBearerAuth,
    ApiOkResponse,
    ApiOperation,
} from '@nestjs/swagger';
import { ApiStandardResponses } from '../docs/api-standard-responses.decorator';
import { TenantScopeGuard } from '../guards/tenant-scope.guard';
import { FullConnectionAccessGuard } from '@libs/identity/infrastructure/adapters/services/permissions/full-connection-access.guard';
import {
    Action,
    ResourceType,
} from '@libs/identity/domain/permissions/enums/permissions.enum';
import {
    CheckPolicies,
    PolicyGuard,
} from '@libs/identity/infrastructure/adapters/services/permissions/policy.guard';
import { checkWorkspacePermissions } from '@libs/identity/infrastructure/adapters/services/permissions/policy.handlers';

@ApiTags('Agent')
@ApiBearerAuth('jwt')
@ApiStandardResponses()
@UseGuards(TenantScopeGuard)
@Controller('agent')
export class AgentController {
    constructor(
        private readonly conversationAgentUseCase: ConversationAgentUseCase,

        @Inject(REQUEST)
        private readonly request: UserRequest,
    ) {}

    @Post('/conversation')
    // Its tools read every Git connection of the organization: a member
    // granted only some connections is refused until they are scoped.
    @UseGuards(FullConnectionAccessGuard, PolicyGuard)
    // Its tools also write the rules, memories and issues of every
    // repository of the workspace.
    @CheckPolicies(
        checkWorkspacePermissions({
            action: Action.Manage,
            resource: ResourceType.KodyRules,
        }),
    )
    @ApiOperation({
        summary: 'Start agent conversation',
        description: 'Send a prompt to the agent and return its response.',
    })
    @ApiOkResponse({
        description: 'Agent response (plain text or JSON string)',
        schema: { type: 'string' },
    })
    public async conversation(
        @Body()
        body: {
            prompt: string;
            organizationAndTeamData: OrganizationAndTeamDataDto;
            /** Optional client-supplied conversation id. When provided, scopes
             *  the thread (and its persisted session) to a single conversation
             *  instead of falling back to a per-user thread. */
            conversationId?: string;
        },
    ) {
        const organizationId = this.request?.user?.organization?.uuid;
        const userId = this.request?.user?.uuid;

        if (!organizationId) {
            throw new Error('Organization ID missing in user request');
        }

        // Thread granularity matters: it keys both log/trace correlation and the
        // persisted `kodus-agent-sessions` record. With only org+team, every
        // user and conversation of a team would collapse onto one thread/record,
        // so we add the user (and an optional conversation id) to keep distinct
        // chats from bleeding into the same session document.
        //
        // `teamId` is genuinely optional (`OrganizationAndTeamDataDto.teamId`
        // is `@IsOptional()` — an org-only conversation is a valid case), but
        // it was spliced in unconditionally here while `userId` and
        // `conversationId` right below it already use the conditional-spread
        // pattern. `createThreadId` rejects any identifier that is present
        // but empty/undefined, so an org-only request (or one that omits
        // `organizationAndTeamData` altogether) crashed with a raw "Cannot
        // read properties of undefined (reading 'teamId')" / "Identificador
        // teamId não pode ser... undefined" 500 (prod, BetterStack,
        // 2026-09-16) instead of just falling back to org+user granularity.
        const teamId = body?.organizationAndTeamData?.teamId;
        const thread = createThreadId(
            {
                organizationId,
                ...(teamId ? { teamId } : {}),
                ...(userId ? { userId } : {}),
                ...(body.conversationId
                    ? { conversationId: body.conversationId }
                    : {}),
            },
            {
                prefix: 'cmc', // Code Management Chat
            },
        );

        // Only these travel on: the rest of the conversation's context is
        // built by the server, never taken from the request.
        return this.conversationAgentUseCase.execute({
            prompt: body.prompt,
            organizationAndTeamData: {
                organizationId,
                ...(teamId ? { teamId } : {}),
            },
            thread,
            organizationAccess: {},
        });
    }
}
