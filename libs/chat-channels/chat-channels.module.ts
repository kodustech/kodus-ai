import { forwardRef, Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';

import { AgentsModule } from '@libs/agents/modules/agents.module';
import { AuthModule } from '@libs/identity/modules/auth.module';

import { ChatConversationService } from './chat-conversation.service';
import { ChatLinksService } from './chat-links.service';
import { DiscordGatewayService } from './discord/discord-gateway.service';
import { CHAT_CHANNELS_MODELS } from './persistence/chat-channels.models';
import { ChatChannelsRepository } from './persistence/chat-channels.repository';

/** Only for the API: Kody's operations exist, and are called, there. */
@Module({
    imports: [
        forwardRef(() => AgentsModule),
        forwardRef(() => AuthModule),
        MongooseModule.forFeature(CHAT_CHANNELS_MODELS),
    ],
    providers: [
        ChatChannelsRepository,
        ChatLinksService,
        ChatConversationService,
        DiscordGatewayService,
    ],
    exports: [ChatLinksService],
})
export class ChatChannelsModule {}
