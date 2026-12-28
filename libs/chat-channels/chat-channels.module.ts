import { forwardRef, Module } from '@nestjs/common';

import { AgentsModule } from '@libs/agents/modules/agents.module';
import { IntegrationConfigModule } from '@libs/integrations/modules/config.module';
import { AuthModule } from '@libs/identity/modules/auth.module';
import { UserCoreModule } from '@libs/identity/modules/user-core.module';
import { TeamMembersModule } from '@libs/organization/modules/teamMembers.module';
import { PlatformModule } from '@libs/platform/modules/platform.module';

import { ChatConnectionsService } from './chat-connections.service';
import { ChatConversationService } from './chat-conversation.service';
import { ChatGatewayService } from './chat-gateway.service';
import { ChatNoticesModule } from './notices/chat-notices.module';
import { PeopleService } from './people/people.service';

/** Only for the API: Kody's operations exist, and are called, there. */
@Module({
    imports: [
        forwardRef(() => AgentsModule),
        forwardRef(() => AuthModule),
        forwardRef(() => IntegrationConfigModule),
        forwardRef(() => UserCoreModule),
        forwardRef(() => TeamMembersModule),
        forwardRef(() => PlatformModule),
        ChatNoticesModule,
    ],
    providers: [
        ChatConnectionsService,
        ChatConversationService,
        ChatGatewayService,
        PeopleService,
    ],
    exports: [ChatConnectionsService, PeopleService],
})
export class ChatChannelsModule {}
