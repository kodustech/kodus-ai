import { forwardRef, Global, Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';

import { UserCoreModule } from '@libs/identity/modules/user-core.module';
import { CHAT_NOTICES_TOKEN } from '@libs/notifications/domain/contracts/chat-notices.contract';
import { GIT_PEOPLE_TOKEN } from '@libs/notifications/domain/contracts/git-people.contract';
import { NotificationModule } from '@libs/notifications/modules/notification.module';
import { PlatformDataModule } from '@libs/platformData/platformData.module';

import { ChatApps } from '../chat-apps';
import { GitPeopleService } from '../people/git-people.service';
import { CHAT_CHANNELS_MODELS } from '../persistence/chat-channels.models';
import { ChatChannelsRepository } from '../persistence/chat-channels.repository';
import { ChatNoticeSettingsService } from './chat-notice-settings.service';
import { ChatNoticesConsumer } from './chat-notices.consumer';
import { ChatNoticesService } from './chat-notices.service';

/**
 * What it takes to post in a chat, without the conversation. For the API and
 * the worker. Global because the notifications module is also loaded where
 * there is no Mongo (webhooks): it takes the token when somebody provides it.
 */
@Global()
@Module({
    imports: [
        NotificationModule,
        UserCoreModule,
        forwardRef(() => PlatformDataModule),
        MongooseModule.forFeature(CHAT_CHANNELS_MODELS),
    ],
    providers: [
        ChatApps,
        ChatChannelsRepository,
        ChatNoticeSettingsService,
        ChatNoticesService,
        ChatNoticesConsumer,
        GitPeopleService,
        { provide: GIT_PEOPLE_TOKEN, useExisting: GitPeopleService },
        { provide: CHAT_NOTICES_TOKEN, useExisting: ChatNoticesService },
    ],
    exports: [
        CHAT_NOTICES_TOKEN,
        GIT_PEOPLE_TOKEN,
        ChatApps,
        ChatChannelsRepository,
        ChatNoticeSettingsService,
        GitPeopleService,
    ],
})
export class ChatNoticesModule {}
