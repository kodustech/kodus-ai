import { forwardRef, Module } from '@nestjs/common';

import { AgentsModule } from '@libs/agents/modules/agents.module';
import { IntegrationConfigModule } from '@libs/integrations/modules/config.module';
import { AuthModule } from '@libs/identity/modules/auth.module';
import { UserCoreModule } from '@libs/identity/modules/user-core.module';

import { ChatConnectionsService } from './chat-connections.service';
import { ChatConversationService } from './chat-conversation.service';
import { ChatGatewayService } from './chat-gateway.service';
import { ChatNoticesModule } from './notices/chat-notices.module';

/** Only for the API: Kody's operations exist, and are called, there. */
@Module({
    imports: [
        forwardRef(() => AgentsModule),
        forwardRef(() => AuthModule),
        forwardRef(() => IntegrationConfigModule),
        forwardRef(() => UserCoreModule),
        ChatNoticesModule,
    ],
    providers: [
        ChatConnectionsService,
        ChatConversationService,
        ChatGatewayService,
    ],
    exports: [ChatConnectionsService],
})
export class ChatChannelsModule {}
