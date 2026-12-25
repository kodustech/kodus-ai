import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import type { ChatApp } from './chat-app';
import type { ChatPlatform } from './chat-channels.types';
import { DiscordApp } from './discord/discord-app';
import { SlackApp } from './slack/slack-app';

/** The chat platforms, with what this install has set up for each. */
@Injectable()
export class ChatApps {
    private readonly apps: Record<ChatPlatform, ChatApp>;

    constructor(private readonly config: ConfigService) {
        const read = (name: string) =>
            config.get<string>(name)?.trim() || undefined;
        this.apps = {
            slack: new SlackApp({
                appToken: read('SLACK_APP_TOKEN'),
                botToken: read('SLACK_BOT_TOKEN'),
                clientId: read('SLACK_CLIENT_ID'),
                clientSecret: read('SLACK_CLIENT_SECRET'),
            }),
            discord: new DiscordApp({
                botToken: read('DISCORD_BOT_TOKEN'),
                clientSecret: read('DISCORD_CLIENT_SECRET'),
            }),
        };
    }

    get(platform: ChatPlatform): ChatApp {
        return this.apps[platform];
    }

    /** Those Kody can be online in. */
    configured(): ChatApp[] {
        return Object.values(this.apps).filter((app) => app.configured);
    }

    /** An address of the web app. */
    webUrl(path: string): string {
        // Self-hosted installs set NEXTAUTH_URL, cloud sets API_FRONTEND_URL.
        const address =
            this.config.get<string>('API_FRONTEND_URL')?.trim() ||
            this.config.get<string>('NEXTAUTH_URL')?.trim();
        if (!address) {
            throw new Error(
                'Neither API_FRONTEND_URL nor NEXTAUTH_URL is configured: one is needed to connect a chat.',
            );
        }
        return new URL(path, address).toString();
    }

    /** Where the platform sends people back: registered in it as is. */
    redirectUri(platform: ChatPlatform): string {
        return this.webUrl(`/chat/${platform}`);
    }
}
